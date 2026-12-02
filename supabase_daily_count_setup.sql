-- ==============================================================================
-- RECY_SENSE - REGISTRO DE CONTEO DIARIO Y FILTRO POR DÍA (UTC-4)
-- Universidad Central del Este (UCE)
-- ==============================================================================
-- 1. Crea la tabla `resumen_diario_residuos` para registrar el conteo por día.
-- 2. Sincroniza el histórico existente desde `lecturas_sensores` (hora local RD).
-- 3. Crea un trigger automático para actualizar el conteo del día en cada lectura del ESP32.
-- 4. Actualiza `obtener_metricas_dashboard(p_ubicacion, p_fecha)` para filtrar por día.
-- ==============================================================================

-- 1. Tabla de registro diario por ubicación
CREATE TABLE IF NOT EXISTS public.resumen_diario_residuos (
    fecha DATE NOT NULL,
    ubicacion TEXT NOT NULL,
    papel BIGINT NOT NULL DEFAULT 0,
    carton BIGINT NOT NULL DEFAULT 0,
    plastico BIGINT NOT NULL DEFAULT 0,
    total BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    PRIMARY KEY (fecha, ubicacion)
);

ALTER TABLE public.resumen_diario_residuos ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Permitir lectura de resumen diario" ON public.resumen_diario_residuos;
CREATE POLICY "Permitir lectura de resumen diario"
ON public.resumen_diario_residuos FOR SELECT
TO anon, authenticated
USING (true);

-- 2. Función auxiliar para normalizar ubicación y tipo de residuo
CREATE OR REPLACE FUNCTION public.fn_actualizar_resumen_diario()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_fecha DATE;
    v_ubicacion TEXT;
    v_tipo_norm TEXT;
    v_cnt BIGINT;
    v_papel BIGINT := 0;
    v_carton BIGINT := 0;
    v_plastico BIGINT := 0;
BEGIN
    v_cnt := COALESCE(NEW.conteo, 0)::BIGINT;
    IF v_cnt <= 0 THEN
        RETURN NEW;
    END IF;

    v_fecha := (COALESCE(NEW.created_at, NOW()) AT TIME ZONE 'America/Santo_Domingo')::DATE;
    v_ubicacion := CASE
        WHEN LOWER(COALESCE(NEW.ubicacion, 'laboratorios')) LIKE '%biblio%' THEN 'biblioteca'
        ELSE 'laboratorios'
    END;

    v_tipo_norm := LOWER(TRANSLATE(TRIM(COALESCE(NEW.tipo_residuo, '')), 'áéíóúÁÉÍÓÚ', 'aeiouAEIOU'));
    IF v_tipo_norm LIKE '%carton%' OR v_tipo_norm LIKE '%cardboard%' THEN
        v_carton := v_cnt;
    ELSIF v_tipo_norm LIKE '%plastic%' THEN
        v_plastico := v_cnt;
    ELSE
        v_papel := v_cnt;
    END IF;

    INSERT INTO public.resumen_diario_residuos (fecha, ubicacion, papel, carton, plastico, total, updated_at)
    VALUES (v_fecha, v_ubicacion, v_papel, v_carton, v_plastico, v_cnt, NOW())
    ON CONFLICT (fecha, ubicacion) DO UPDATE
    SET papel = public.resumen_diario_residuos.papel + EXCLUDED.papel,
        carton = public.resumen_diario_residuos.carton + EXCLUDED.carton,
        plastico = public.resumen_diario_residuos.plastico + EXCLUDED.plastico,
        total = public.resumen_diario_residuos.total + EXCLUDED.total,
        updated_at = NOW();

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_actualizar_resumen_diario ON public.lecturas_sensores;
CREATE TRIGGER trg_actualizar_resumen_diario
    AFTER INSERT ON public.lecturas_sensores
    FOR EACH ROW EXECUTE FUNCTION public.fn_actualizar_resumen_diario();

-- 3. Poblar / recalcular el resumen diario con todas las lecturas históricas existentes
TRUNCATE TABLE public.resumen_diario_residuos;

INSERT INTO public.resumen_diario_residuos (fecha, ubicacion, papel, carton, plastico, total, updated_at)
SELECT
    (created_at AT TIME ZONE 'America/Santo_Domingo')::DATE AS fecha,
    CASE
        WHEN LOWER(COALESCE(ubicacion, 'laboratorios')) LIKE '%biblio%' THEN 'biblioteca'
        ELSE 'laboratorios'
    END AS ubicacion,
    SUM(CASE
        WHEN LOWER(TRANSLATE(TRIM(COALESCE(tipo_residuo, '')), 'áéíóúÁÉÍÓÚ', 'aeiouAEIOU')) NOT LIKE '%carton%'
         AND LOWER(COALESCE(tipo_residuo, '')) NOT LIKE '%cardboard%'
         AND LOWER(TRANSLATE(TRIM(COALESCE(tipo_residuo, '')), 'áéíóúÁÉÍÓÚ', 'aeiouAEIOU')) NOT LIKE '%plastic%'
        THEN COALESCE(conteo, 0) ELSE 0
    END)::BIGINT AS papel,
    SUM(CASE
        WHEN LOWER(TRANSLATE(TRIM(COALESCE(tipo_residuo, '')), 'áéíóúÁÉÍÓÚ', 'aeiouAEIOU')) LIKE '%carton%'
          OR LOWER(COALESCE(tipo_residuo, '')) LIKE '%cardboard%'
        THEN COALESCE(conteo, 0) ELSE 0
    END)::BIGINT AS carton,
    SUM(CASE
        WHEN LOWER(TRANSLATE(TRIM(COALESCE(tipo_residuo, '')), 'áéíóúÁÉÍÓÚ', 'aeiouAEIOU')) LIKE '%plastic%'
        THEN COALESCE(conteo, 0) ELSE 0
    END)::BIGINT AS plastico,
    SUM(COALESCE(conteo, 0))::BIGINT AS total,
    NOW()
FROM public.lecturas_sensores
GROUP BY 1, 2
HAVING SUM(COALESCE(conteo, 0)) > 0;

-- 4. Reemplazar RPC obtener_metricas_dashboard soportando filtro opcional por día (p_fecha)
DROP FUNCTION IF EXISTS public.obtener_metricas_dashboard(TEXT);
DROP FUNCTION IF EXISTS public.obtener_metricas_dashboard(TEXT, DATE);

CREATE OR REPLACE FUNCTION public.obtener_metricas_dashboard(
    p_ubicacion TEXT DEFAULT 'laboratorios',
    p_fecha DATE DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_location TEXT;
    v_is_biblio BOOLEAN;
    v_paper_count BIGINT := 0;
    v_cardboard_count BIGINT := 0;
    v_plastic_count BIGINT := 0;
    v_total_count BIGINT := 0;
    v_paper_fill NUMERIC := 0;
    v_cardboard_fill NUMERIC := 0;
    v_plastic_fill NUMERIC := 0;
    v_morning BIGINT := 0;
    v_afternoon BIGINT := 0;
    v_night BIGINT := 0;
    v_peak_hour TEXT := '--:--';
    v_max_hour_cnt BIGINT := 0;
    v_hr_total BIGINT := 0;
    v_hours TEXT[] := ARRAY[
        '08:00','09:00','10:00','11:00','12:00','13:00','14:00','15:00',
        '16:00','17:00','18:00','19:00','20:00','21:00','22:00','23:00'
    ];
    v_paper_series BIGINT[];
    v_cardboard_series BIGINT[];
    v_plastic_series BIGINT[];
BEGIN
    v_is_biblio := LOWER(COALESCE(p_ubicacion, 'laboratorios')) LIKE '%biblio%';
    v_location := CASE WHEN v_is_biblio THEN 'biblioteca' ELSE 'laboratorios' END;

    -- 1. Totales por residuo y turno filtrados por ubicación y fecha local (si p_fecha no es NULL)
    WITH base AS (
        SELECT
            CASE
                WHEN LOWER(TRANSLATE(TRIM(COALESCE(tipo_residuo, '')), 'áéíóúÁÉÍÓÚ', 'aeiouAEIOU')) LIKE '%carton%'
                  OR LOWER(COALESCE(tipo_residuo, '')) LIKE '%cardboard%' THEN 'cardboard'
                WHEN LOWER(TRANSLATE(TRIM(COALESCE(tipo_residuo, '')), 'áéíóúÁÉÍÓÚ', 'aeiouAEIOU')) LIKE '%plastic%' THEN 'plastic'
                ELSE 'paper'
            END AS waste_type,
            COALESCE(conteo, 0)::BIGINT AS cnt,
            EXTRACT(HOUR FROM (created_at AT TIME ZONE 'America/Santo_Domingo'))::INT AS local_hour
        FROM public.lecturas_sensores
        WHERE (
            CASE
                WHEN v_is_biblio THEN LOWER(COALESCE(ubicacion, '')) LIKE '%biblio%'
                ELSE LOWER(COALESCE(ubicacion, 'laboratorios')) LIKE '%lab%'
            END
        )
        AND (p_fecha IS NULL OR (created_at AT TIME ZONE 'America/Santo_Domingo')::DATE = p_fecha)
    )
    SELECT
        COALESCE(SUM(CASE WHEN waste_type = 'paper' THEN cnt ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN waste_type = 'cardboard' THEN cnt ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN waste_type = 'plastic' THEN cnt ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN local_hour >= 6 AND local_hour < 12 THEN cnt ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN local_hour >= 12 AND local_hour < 18 THEN cnt ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN local_hour >= 18 OR local_hour < 6 THEN cnt ELSE 0 END), 0)
    INTO
        v_paper_count,
        v_cardboard_count,
        v_plastic_count,
        v_morning,
        v_afternoon,
        v_night
    FROM base;

    v_total_count := v_paper_count + v_cardboard_count + v_plastic_count;

    -- 2. Nivel de llenado más reciente por residuo (hasta la fecha elegida o actual)
    SELECT
        COALESCE(MAX(CASE WHEN waste_type = 'paper' THEN fill_val END), 0),
        COALESCE(MAX(CASE WHEN waste_type = 'cardboard' THEN fill_val END), 0),
        COALESCE(MAX(CASE WHEN waste_type = 'plastic' THEN fill_val END), 0)
    INTO v_paper_fill, v_cardboard_fill, v_plastic_fill
    FROM (
        SELECT DISTINCT ON (waste_type)
            waste_type,
            nivel_llenado AS fill_val
        FROM (
            SELECT
                CASE
                    WHEN LOWER(TRANSLATE(TRIM(COALESCE(tipo_residuo, '')), 'áéíóúÁÉÍÓÚ', 'aeiouAEIOU')) LIKE '%carton%'
                      OR LOWER(COALESCE(tipo_residuo, '')) LIKE '%cardboard%' THEN 'cardboard'
                    WHEN LOWER(TRANSLATE(TRIM(COALESCE(tipo_residuo, '')), 'áéíóúÁÉÍÓÚ', 'aeiouAEIOU')) LIKE '%plastic%' THEN 'plastic'
                    ELSE 'paper'
                END AS waste_type,
                nivel_llenado,
                created_at
            FROM public.lecturas_sensores
            WHERE nivel_llenado IS NOT NULL
              AND (
                  CASE
                      WHEN v_is_biblio THEN LOWER(COALESCE(ubicacion, '')) LIKE '%biblio%'
                      ELSE LOWER(COALESCE(ubicacion, 'laboratorios')) LIKE '%lab%'
                  END
              )
              AND (p_fecha IS NULL OR (created_at AT TIME ZONE 'America/Santo_Domingo')::DATE <= p_fecha)
        ) sub
        ORDER BY waste_type, created_at DESC
    ) latest;

    -- 3. Series horarias (08:00 a 23:00 hora local) y hora pico
    WITH hours_grid AS (
        SELECT h, ord
        FROM UNNEST(v_hours) WITH ORDINALITY AS t(h, ord)
    ),
    hourly_agg AS (
        SELECT
            LPAD(EXTRACT(HOUR FROM (created_at AT TIME ZONE 'America/Santo_Domingo'))::INT::TEXT, 2, '0') || ':00' AS hour_key,
            SUM(CASE WHEN waste_type = 'paper' THEN cnt ELSE 0 END)::BIGINT AS p_cnt,
            SUM(CASE WHEN waste_type = 'cardboard' THEN cnt ELSE 0 END)::BIGINT AS c_cnt,
            SUM(CASE WHEN waste_type = 'plastic' THEN cnt ELSE 0 END)::BIGINT AS pl_cnt
        FROM (
            SELECT
                CASE
                    WHEN LOWER(TRANSLATE(TRIM(COALESCE(tipo_residuo, '')), 'áéíóúÁÉÍÓÚ', 'aeiouAEIOU')) LIKE '%carton%'
                      OR LOWER(COALESCE(tipo_residuo, '')) LIKE '%cardboard%' THEN 'cardboard'
                    WHEN LOWER(TRANSLATE(TRIM(COALESCE(tipo_residuo, '')), 'áéíóúÁÉÍÓÚ', 'aeiouAEIOU')) LIKE '%plastic%' THEN 'plastic'
                    ELSE 'paper'
                END AS waste_type,
                COALESCE(conteo, 0)::BIGINT AS cnt,
                created_at
            FROM public.lecturas_sensores
            WHERE (
                CASE
                    WHEN v_is_biblio THEN LOWER(COALESCE(ubicacion, '')) LIKE '%biblio%'
                    ELSE LOWER(COALESCE(ubicacion, 'laboratorios')) LIKE '%lab%'
                END
            )
            AND (p_fecha IS NULL OR (created_at AT TIME ZONE 'America/Santo_Domingo')::DATE = p_fecha)
        ) classified
        GROUP BY 1
    )
    SELECT
        ARRAY_AGG(COALESCE(a.p_cnt, 0) ORDER BY g.ord),
        ARRAY_AGG(COALESCE(a.c_cnt, 0) ORDER BY g.ord),
        ARRAY_AGG(COALESCE(a.pl_cnt, 0) ORDER BY g.ord)
    INTO v_paper_series, v_cardboard_series, v_plastic_series
    FROM hours_grid g
    LEFT JOIN hourly_agg a ON a.hour_key = g.h;

    FOR i IN 1..ARRAY_LENGTH(v_hours, 1) LOOP
        v_hr_total := COALESCE(v_paper_series[i], 0) + COALESCE(v_cardboard_series[i], 0) + COALESCE(v_plastic_series[i], 0);
        IF v_hr_total > v_max_hour_cnt THEN
            v_max_hour_cnt := v_hr_total;
            v_peak_hour := v_hours[i];
        END IF;
    END LOOP;

    RETURN json_build_object(
        'location', v_location,
        'dateFilter', p_fecha,
        'totalCount', v_total_count,
        'paperCount', v_paper_count,
        'cardboardCount', v_cardboard_count,
        'plasticCount', v_plastic_count,
        'paperFill', COALESCE(v_paper_fill, 0),
        'cardboardFill', COALESCE(v_cardboard_fill, 0),
        'plasticFill', COALESCE(v_plastic_fill, 0),
        'peakHour', v_peak_hour,
        'peakDetails', CASE
            WHEN v_max_hour_cnt > 0 THEN v_max_hour_cnt || ' depósitos registrados en esta franja'
            ELSE 'Sin registros de actividad para este día'
        END,
        'averagePerHour', ROUND((v_total_count::NUMERIC / ARRAY_LENGTH(v_hours, 1)), 1)::TEXT,
        'shifts', json_build_object(
            'morning', v_morning,
            'afternoon', v_afternoon,
            'night', v_night
        ),
        'chartData', json_build_object(
            'labels', v_hours,
            'datasets', json_build_array(
                json_build_object('label', 'Papel', 'data', v_paper_series, 'borderColor', '#2b7fff', 'backgroundColor', '#2b7fff', 'tension', 0.3),
                json_build_object('label', 'Cartón', 'data', v_cardboard_series, 'borderColor', '#d97706', 'backgroundColor', '#d97706', 'tension', 0.3),
                json_build_object('label', 'Plástico', 'data', v_plastic_series, 'borderColor', '#8b5cf6', 'backgroundColor', '#8b5cf6', 'tension', 0.3)
            )
        )
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.obtener_metricas_dashboard(TEXT, DATE) TO anon, authenticated;
