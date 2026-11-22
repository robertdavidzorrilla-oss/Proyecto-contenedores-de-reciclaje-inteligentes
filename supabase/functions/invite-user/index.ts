// @ts-nocheck
// supabase/functions/invite-user/index.ts
// Función Edge de Supabase para invitar usuarios por correo electrónico de forma segura con service_role_key
// Nota: Este archivo está diseñado para ejecutarse en el entorno Deno de Supabase.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const { email, role, redirectTo } = await req.json();

    if (!email) {
      return new Response(JSON.stringify({ error: "El correo electrónico es requerido." }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const assignedRole = role === "Administrador" ? "Administrador" : "Usuario Común";

    // Inicializar cliente Supabase con privilegios administrativos en Deno
    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      { auth: { autoRefreshToken: false, persistSession: false } }
    );

    // Enviar invitación oficial por correo vía Supabase Auth
    const { data: inviteData, error: inviteError } = await supabaseAdmin.auth.admin.inviteUserByEmail(email, {
      data: { role: assignedRole },
      redirectTo: redirectTo || undefined,
    });

    if (inviteError) {
      throw inviteError;
    }

    // Asegurar que el rol quede registrado en la tabla profiles
    if (inviteData?.user) {
      await supabaseAdmin.from("profiles").upsert({
        id: inviteData.user.id,
        email: email,
        role: assignedRole,
        updated_at: new Date().toISOString(),
      });
    }

    return new Response(
      JSON.stringify({
        success: true,
        message: `Invitación enviada por correo a ${email} con el rol ${assignedRole}.`,
        user: inviteData.user,
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  } catch (error: any) {
    return new Response(JSON.stringify({ error: error?.message || "Error desconocido" }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
