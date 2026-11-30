-- ==============================================================================
-- RECY_SENSE - CORRECCIÓN DE MÉTRICAS DEL DASHBOARD Y ZONA HORARIA (UTC-4)
-- Universidad Central del Este (UCE)
-- ==============================================================================
-- Corrige la función RPC obtener_metricas_dashboard para que:
-- 1. Filtre por ubicación ('laboratorios' o 'biblioteca').
-- 2. Convierta created_at a hora local de República Dominicana (America/Santo_Domingo, UTC-4).
-- 3. Devuelva los turnos correctos: morning (06:00-11:59), afternoon (12:00-17:59), night (18:00-05:59).
-- 4. Calcule y devuelva chartData, peakHour, peakDetails y averagePerHour para la gráfica y tarjeta.
-- 5. Tome el nivel de llenado más reciente de cada residuo sin contar filas con conteo = 0 como 1.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.obtener_metricas_dashboard(
    p_ubicacion TEXT DEFAULT 'laboratorios'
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

    -- 1. Totales por residuo y por turno usando zona horaria local (America/Santo_Domingo / UTC-4)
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
        WHERE CASE
            WHEN v_is_biblio THEN LOWER(COALESCE(ubicacion, '')) LIKE '%biblio%'
            ELSE LOWER(COALESCE(ubicacion, 'laboratorios')) LIKE '%lab%'
        END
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

    -- 2. Nivel de llenado más reciente por cada residuo en la ubicación seleccionada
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
              AND CASE
                  WHEN v_is_biblio THEN LOWER(COALESCE(ubicacion, '')) LIKE '%biblio%'
                  ELSE LOWER(COALESCE(ubicacion, 'laboratorios')) LIKE '%lab%'
              END
        ) sub
        ORDER BY waste_type, created_at DESC
    ) latest;

    -- 3. Series horarias (08:00 a 23:00 hora local) y cálculo de hora pico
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
            WHERE CASE
                WHEN v_is_biblio THEN LOWER(COALESCE(ubicacion, '')) LIKE '%biblio%'
                ELSE LOWER(COALESCE(ubicacion, 'laboratorios')) LIKE '%lab%'
            END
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
            ELSE 'Sin registros de actividad reciente'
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

GRANT EXECUTE ON FUNCTION public.obtener_metricas_dashboard(TEXT) TO anon, authenticated;
