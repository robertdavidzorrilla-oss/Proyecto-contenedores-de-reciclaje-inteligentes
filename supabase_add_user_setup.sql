-- ==============================================================================
-- RECY_SENSE - CONFIGURACIÓN PARA AGREGAR USUARIOS DIRECTAMENTE EN SUPABASE
-- Universidad Central del Este (UCE)
-- ==============================================================================
-- Este script configura la base de datos de Supabase para que el administrador
-- pueda agregar nuevos usuarios directamente desde la interfaz web (sin envío
-- de invitaciones por correo), con contraseña encriptada y rol asignado.
-- ==============================================================================

-- 1. Habilitar extensiones requeridas (pgcrypto es necesaria para hashear contraseñas)
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "pgcrypto" WITH SCHEMA extensions;

-- 2. Asegurar la tabla de perfiles (profiles)
CREATE TABLE IF NOT EXISTS public.profiles (
    id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    email TEXT UNIQUE NOT NULL,
    role TEXT NOT NULL DEFAULT 'Usuario Común' CHECK (role IN ('Administrador', 'Usuario Común')),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Habilitar RLS en profiles
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

-- Política de lectura de perfiles
DROP POLICY IF EXISTS "Permitir lectura de perfiles para autenticados" ON public.profiles;
CREATE POLICY "Permitir lectura de perfiles para autenticados"
ON public.profiles FOR SELECT
TO authenticated
USING (true);

-- Política de actualización de perfiles
DROP POLICY IF EXISTS "Permitir actualización de perfiles" ON public.profiles;
CREATE POLICY "Permitir actualización de perfiles"
ON public.profiles FOR UPDATE
TO authenticated
USING (true);

-- 3. Trigger para crear perfil automáticamente cuando un usuario es insertado en auth.users
CREATE OR REPLACE FUNCTION public.handle_new_user_profile()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
    v_role TEXT := 'Usuario Común';
BEGIN
    IF NEW.raw_user_meta_data->>'role' IS NOT NULL THEN
        v_role := NEW.raw_user_meta_data->>'role';
    END IF;

    INSERT INTO public.profiles (id, email, role, created_at, updated_at)
    VALUES (NEW.id, NEW.email, v_role, NOW(), NOW())
    ON CONFLICT (id) DO UPDATE
    SET email = EXCLUDED.email,
        role = COALESCE(public.profiles.role, EXCLUDED.role),
        updated_at = NOW();

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.handle_new_user_profile();

-- 4. Limpiar función anterior de invitación si existía
DROP FUNCTION IF EXISTS public.invitar_usuario_admin(TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.invitar_usuario_admin(TEXT, TEXT);

-- 5. Procedimiento Almacenado: agregar_usuario_admin (Requisito 7)
-- Crea el usuario directamente en auth.users (confirmado), auth.identities y public.profiles
CREATE OR REPLACE FUNCTION public.agregar_usuario_admin(
    p_email TEXT,
    p_password TEXT,
    p_role TEXT DEFAULT 'Usuario Común'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
    v_email TEXT;
    v_user_id UUID;
    v_encrypted_pw TEXT;
BEGIN
    -- Verificar que quien llama desde la web sea Administrador
    IF auth.uid() IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM public.profiles
            WHERE id = auth.uid() AND role = 'Administrador'
        ) THEN
            RAISE EXCEPTION 'Acceso no autorizado: Solo administradores pueden agregar usuarios.';
        END IF;
    END IF;

    v_email := LOWER(TRIM(p_email));

    -- Validar formato de correo electrónico
    IF v_email IS NULL OR v_email !~* '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' THEN
        RAISE EXCEPTION 'Dirección de correo electrónico inválida: %', p_email;
    END IF;

    -- Validar longitud mínima de contraseña
    IF p_password IS NULL OR LENGTH(p_password) < 6 THEN
        RAISE EXCEPTION 'La contraseña debe tener al menos 6 caracteres.';
    END IF;

    -- Validar rol permitido
    IF p_role NOT IN ('Administrador', 'Usuario Común') THEN
        RAISE EXCEPTION 'Rol no permitido: %. Debe ser "Administrador" o "Usuario Común"', p_role;
    END IF;

    -- Verificar si el usuario ya existe en auth.users
    SELECT id INTO v_user_id FROM auth.users WHERE LOWER(email) = v_email;
    IF v_user_id IS NOT NULL THEN
        RAISE EXCEPTION 'El usuario con el correo % ya existe en el sistema.', v_email;
    END IF;

    -- Generar UUID y hash bcrypt de la contraseña
    v_user_id := gen_random_uuid();
    v_encrypted_pw := crypt(p_password, gen_salt('bf'));

    -- Insertar usuario directamente en auth.users ya confirmado para que pueda iniciar sesión de inmediato
    INSERT INTO auth.users (
        instance_id,
        id,
        aud,
        role,
        email,
        encrypted_password,
        email_confirmed_at,
        raw_app_meta_data,
        raw_user_meta_data,
        created_at,
        updated_at,
        confirmation_token,
        email_change,
        email_change_token_new,
        recovery_token
    ) VALUES (
        '00000000-0000-0000-0000-000000000000',
        v_user_id,
        'authenticated',
        'authenticated',
        v_email,
        v_encrypted_pw,
        NOW(),
        '{"provider":"email","providers":["email"]}'::jsonb,
        jsonb_build_object('role', p_role),
        NOW(),
        NOW(),
        '',
        '',
        '',
        ''
    );

    -- Insertar identidad de proveedor 'email' requerida por Supabase Auth
    INSERT INTO auth.identities (
        id,
        user_id,
        identity_data,
        provider,
        provider_id,
        last_sign_in_at,
        created_at,
        updated_at
    ) VALUES (
        gen_random_uuid(),
        v_user_id,
        jsonb_build_object(
            'sub', v_user_id::text,
            'email', v_email,
            'email_verified', true,
            'phone_verified', false
        ),
        'email',
        v_user_id::text,
        NOW(),
        NOW(),
        NOW()
    );

    -- Asegurar registro en public.profiles con el rol indicado
    INSERT INTO public.profiles (id, email, role, created_at, updated_at)
    VALUES (v_user_id, v_email, p_role, NOW(), NOW())
    ON CONFLICT (id) DO UPDATE
    SET email = EXCLUDED.email,
        role = EXCLUDED.role,
        updated_at = NOW();

    RETURN jsonb_build_object(
        'success', true,
        'status', 'created',
        'user_id', v_user_id,
        'email', v_email,
        'role', p_role,
        'message', 'Usuario agregado con éxito al sistema.'
    );
END;
$$;

-- Permitir ejecución de la función a usuarios autenticados (la validación de Administrador está dentro)
GRANT EXECUTE ON FUNCTION public.agregar_usuario_admin(TEXT, TEXT, TEXT) TO authenticated;

-- 6. Procedimiento para cambiar roles de usuarios existentes
CREATE OR REPLACE FUNCTION public.cambiar_rol_usuario(
    p_user_id UUID,
    p_nuevo_rol TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
BEGIN
    IF p_nuevo_rol NOT IN ('Administrador', 'Usuario Común') THEN
        RAISE EXCEPTION 'Rol no permitido: %', p_nuevo_rol;
    END IF;

    UPDATE public.profiles
    SET role = p_nuevo_rol, updated_at = NOW()
    WHERE id = p_user_id;

    RETURN jsonb_build_object('success', true, 'user_id', p_user_id, 'new_role', p_nuevo_rol);
END;
$$;
