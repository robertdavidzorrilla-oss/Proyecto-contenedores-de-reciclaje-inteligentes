// js/data/wasteRepository.js
import { supabase } from './supabaseClient.js';
import { CONFIG } from '../config.js';

export class WasteRepository {
  /**
   * Convierte una fecha a formato local YYYY-MM-DD sin desfase UTC
   */
  static toLocalDateKey(dateInput) {
    const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
    if (isNaN(date.getTime())) return null;
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  /**
   * Obtiene el resumen del Dashboard consumiendo la función RPC de Supabase
   * con fallback automático para procesar lecturas locales si la RPC no existe.
   */
  static async getDashboardMetrics(location = 'laboratorios', dateFilter = null) {
    const normalizedDate = dateFilter || null;
    try {
      const { data, error } = await supabase.rpc('obtener_metricas_dashboard', {
        p_ubicacion: location,
        p_fecha: normalizedDate
      });
      // Solo usar la RPC si devuelve la estructura completa y respeta el filtro de fecha solicitado
      if (
        !error &&
        data &&
        data.totalCount !== undefined &&
        data.chartData &&
        Array.isArray(data.chartData.datasets) &&
        data.shifts &&
        data.shifts.night !== undefined &&
        (data.dateFilter ?? null) === normalizedDate
      ) {
        return data;
      }
    } catch (error) {
      console.warn(`RPC obtener_metricas_dashboard para ${location} no disponible o incompleta, calculando desde lecturas:`, error);
    }

    // Fallback: calcular las métricas desde la tabla lecturas_sensores en hora local del navegador
    return await this.calculateMetricsFromReadings(location, normalizedDate);
  }

  /**
   * Calcula las métricas del dashboard directamente desde las lecturas filtradas por ubicación y día
   */
  static async calculateMetricsFromReadings(targetLocation = 'laboratorios', dateFilter = null) {
    try {
      const allReadings = await this.getAllReadings();
      
      // Filtrar lecturas para la ubicación seleccionada
      const locReadings = allReadings.filter(item => {
        const itemLoc = item.ubicacion ? item.ubicacion.toLowerCase().trim() : 'laboratorios';
        return targetLocation === 'biblioteca' 
          ? itemLoc.includes('biblio')
          : (itemLoc.includes('lab') || itemLoc === 'laboratorios');
      });

      const counts = { paper: 0, cardboard: 0, plastic: 0 };
      const fills = { paper: 0, cardboard: 0, plastic: 0 };
      const fillSet = { paper: false, cardboard: false, plastic: false };
      const hourlyStats = {
        paper: {},
        cardboard: {},
        plastic: {}
      };
      const shiftCounts = { morning: 0, afternoon: 0, night: 0 };

      const defaultHours = ['08:00', '09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '17:00', '18:00', '19:00', '20:00', '21:00', '22:00', '23:00'];
      defaultHours.forEach(h => {
        hourlyStats.paper[h] = 0;
        hourlyStats.cardboard[h] = 0;
        hourlyStats.plastic[h] = 0;
      });

      locReadings.forEach(item => {
        const rawType = String(item.tipo_residuo || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        let type = 'paper';
        if (rawType.includes('carton') || rawType.includes('cardboard')) type = 'cardboard';
        else if (rawType.includes('plastic')) type = 'plastic';

        const itemDateKey = this.toLocalDateKey(item.created_at);

        // Nivel de llenado más reciente registrado hasta el día seleccionado (ordenado DESC)
        if (
          !fillSet[type] &&
          item.nivel_llenado !== undefined &&
          item.nivel_llenado !== null &&
          (!dateFilter || !itemDateKey || itemDateKey <= dateFilter)
        ) {
          fills[type] = Number(item.nivel_llenado) || 0;
          fillSet[type] = true;
        }

        // Si hay filtro de día, omitir conteos de otras fechas
        if (dateFilter && itemDateKey !== dateFilter) {
          return;
        }

        // Importante: respetar conteo = 0 (lecturas exclusivas de ultrasonido) en vez de convertir 0 || 1 en 1
        const rawCount = (item.conteo !== undefined && item.conteo !== null) ? Number(item.conteo) : 1;
        const amount = Number.isNaN(rawCount) ? 0 : rawCount;
        counts[type] += amount;

        const date = new Date(item.created_at);
        if (!isNaN(date.getTime()) && amount > 0) {
          const hour = date.getHours();
          const hourKey = String(hour).padStart(2, '0') + ':00';
          if (hourlyStats[type] && hourlyStats[type][hourKey] !== undefined) {
            hourlyStats[type][hourKey] += amount;
          }

          // Turnos en hora local: Mañana (06:00-11:59), Tarde (12:00-17:59), Noche (18:00-05:59)
          if (hour >= 6 && hour < 12) shiftCounts.morning += amount;
          else if (hour >= 12 && hour < 18) shiftCounts.afternoon += amount;
          else shiftCounts.night += amount;
        }
      });

      const totalCount = counts.paper + counts.cardboard + counts.plastic;

      // Calcular hora pico real en hora local
      const hourlyTotals = {};
      defaultHours.forEach(h => {
        hourlyTotals[h] = (hourlyStats.paper[h] || 0) + (hourlyStats.cardboard[h] || 0) + (hourlyStats.plastic[h] || 0);
      });
      let peakHour = '--:--';
      let maxCnt = 0;
      for (const [h, cnt] of Object.entries(hourlyTotals)) {
        if (cnt > maxCnt) {
          maxCnt = cnt;
          peakHour = h;
        }
      }

      return {
        location: targetLocation,
        dateFilter,
        totalCount,
        paperCount: counts.paper,
        cardboardCount: counts.cardboard,
        plasticCount: counts.plastic,
        paperFill: fills.paper,
        cardboardFill: fills.cardboard,
        plasticFill: fills.plastic,
        peakHour: maxCnt > 0 ? peakHour : '--:--',
        peakDetails: maxCnt > 0
          ? `${maxCnt} depósitos registrados en esta franja`
          : (dateFilter ? 'Sin registros de actividad para este día' : 'Sin registros de actividad reciente'),
        averagePerHour: (totalCount / defaultHours.length).toFixed(1),
        shifts: shiftCounts,
        chartData: {
          labels: defaultHours,
          datasets: [
            { label: 'Papel', data: defaultHours.map(h => hourlyStats.paper[h] || 0), borderColor: '#2b7fff', backgroundColor: '#2b7fff', tension: 0.3 },
            { label: 'Cartón', data: defaultHours.map(h => hourlyStats.cardboard[h] || 0), borderColor: '#d97706', backgroundColor: '#d97706', tension: 0.3 },
            { label: 'Plástico', data: defaultHours.map(h => hourlyStats.plastic[h] || 0), borderColor: '#8b5cf6', backgroundColor: '#8b5cf6', tension: 0.3 }
          ]
        }
      };
    } catch (e) {
      console.error(`Error calculando métricas locales para ${targetLocation}:`, e);
      return {
        location: targetLocation,
        dateFilter,
        totalCount: 0,
        paperCount: 0,
        cardboardCount: 0,
        plasticCount: 0,
        paperFill: 0,
        cardboardFill: 0,
        plasticFill: 0,
        peakHour: '--:--',
        peakDetails: 'Esperando datos...',
        shifts: { morning: 0, afternoon: 0, night: 0 }
      };
    }
  }

  /**
   * Obtiene el histórico completo de lecturas para la generación de reportes
   */
  static async getAllReadings() {
    try {
      const { data, error } = await supabase
        .from('lecturas_sensores')
        .select('*')
        .order('created_at', { ascending: false });

      if (error) throw error;
      return data || [];
    } catch (error) {
      console.error('Error al obtener lecturas para reporte:', error);
      return [];
    }
  }

  /**
   * Escucha inserciones enviadas por el ESP32 en tiempo real mediante Realtime Subscriptions
   */
  static subscribeToLiveUpdates(onNewReading) {
    return supabase
      .channel('realtime-waste-updates')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'lecturas_sensores' },
        (payload) => {
          onNewReading(payload.new);
        }
      )
      .subscribe();
  }
}
