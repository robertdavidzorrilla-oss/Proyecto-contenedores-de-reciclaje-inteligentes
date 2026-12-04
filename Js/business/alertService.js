// js/business/alertService.js
// ------------------------------------------------------------------------------
// Las alertas de llenado por correo se envían desde Supabase
// (Edge Function `send-fill-alert` + Database Webhook), por lo que funcionan
// aunque la consola web esté cerrada.
//
// Este servicio solo se encarga del aviso visual (toast) cuando la web está
// abierta. Ya no envía correos ni depende de una RPC inexistente.
// ------------------------------------------------------------------------------
import { CONFIG, LOCATIONS } from '../config.js';

export class AlertService {
  // Evita mostrar el mismo aviso repetidamente mientras la web está abierta
  static lastToastShown = {};

  // Cooldown de 10 minutos para el toast visual (el anti-spam real vive en Supabase)
  static TOAST_COOLDOWN_MS = 10 * 60 * 1000;

  /**
   * Normaliza el tipo de residuo a las claves internas (paper, cardboard, plastic)
   */
  static normalizeWaste(rawType) {
    const value = String(rawType || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');

    if (value.includes('carton') || value.includes('cardboard')) return 'cardboard';
    if (value.includes('plastic')) return 'plastic';
    return 'paper';
  }

  /**
   * Etiqueta legible de la ubicación
   */
  static getLocationLabel(locationId) {
    return locationId === 'biblioteca' ? LOCATIONS.LIBRARY.label : LOCATIONS.LABS.label;
  }

  /**
   * Evalúa una lectura individual del ESP32 y muestra el toast si supera el umbral.
   * El correo lo envía Supabase de forma independiente.
   * @param {Object} reading - Lectura recibida del ESP32
   * @param {string} currentLocation - 'laboratorios' o 'biblioteca'
   */
  static async checkAndTriggerFillAlerts(reading, currentLocation = 'laboratorios') {
    if (!reading) return;

    const fillLevel = Number(reading.nivel_llenado);
    if (!Number.isFinite(fillLevel) || fillLevel < CONFIG.ALERT_THRESHOLD) return;

    const wasteKey = this.normalizeWaste(reading.tipo_residuo);
    const wasteConfig = CONFIG.WASTE_TYPES[wasteKey.toUpperCase()] || { label: wasteKey };
    const locationLabel = this.getLocationLabel(currentLocation);

    this.showWebAlertToast(
      `${wasteConfig.label} (${fillLevel}%)`,
      locationLabel,
      `${wasteKey}_${currentLocation}`
    );
  }

  /**
   * Evalúa el conjunto de métricas del dashboard y muestra un toast con los
   * residuos que superen el umbral. El correo lo envía Supabase.
   */
  static async checkDashboardMetricsAlerts(metrics, currentLocation = 'laboratorios') {
    if (!metrics) return;

    const wastes = [
      { key: 'paper', fill: metrics.paperFill },
      { key: 'cardboard', fill: metrics.cardboardFill },
      { key: 'plastic', fill: metrics.plasticFill }
    ];

    const exceeded = wastes
      .map((w) => ({
        ...w,
        fill: Number(w.fill),
        label: (CONFIG.WASTE_TYPES[w.key.toUpperCase()] || { label: w.key }).label
      }))
      .filter((w) => Number.isFinite(w.fill) && w.fill >= CONFIG.ALERT_THRESHOLD);

    if (exceeded.length === 0) return;

    // Mostrar solo los residuos cuyo toast no se haya mostrado recientemente
    const now = Date.now();
    const fresh = exceeded.filter((w) => {
      const key = `${w.key}_${currentLocation}`;
      const lastShown = this.lastToastShown[key] || 0;
      return now - lastShown >= this.TOAST_COOLDOWN_MS;
    });

    if (fresh.length === 0) return;

    fresh.forEach((w) => {
      this.lastToastShown[`${w.key}_${currentLocation}`] = now;
    });

    const summary = fresh.map((w) => `${w.label} (${w.fill}%)`).join(', ');
    const locationLabel = this.getLocationLabel(currentLocation);

    this.showWebAlertToast(summary, locationLabel);
  }

  /**
   * Muestra el aviso visual en la interfaz avisando de que el equipo
   * administrador será notificado automáticamente por Supabase.
   */
  static showWebAlertToast(wasteSummary, locationLabel, throttleKey) {
    const now = Date.now();
    if (
      throttleKey &&
      this.lastToastShown[throttleKey] &&
      now - this.lastToastShown[throttleKey] < this.TOAST_COOLDOWN_MS
    ) {
      return;
    }
    if (throttleKey) this.lastToastShown[throttleKey] = now;

    const existingToast = document.getElementById('fill-alert-toast');
    if (existingToast) existingToast.remove();

    const toast = document.createElement('div');
    toast.id = 'fill-alert-toast';
    toast.className = 'fixed bottom-5 right-5 z-50 max-w-sm bg-red-600 text-white p-4 rounded-xl shadow-2xl border border-red-500 animate-bounce flex items-start gap-3 transition-all duration-300';
    toast.innerHTML = `
      <div class="p-2 bg-red-700/60 rounded-lg shrink-0">
        <svg xmlns="http://www.w3.org/2000/svg" class="w-5 h-5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
        </svg>
      </div>
      <div class="flex-1 text-xs">
        <p class="font-bold text-sm">RecySense · Alerta de Llenado</p>
        <p class="mt-0.5">El contenedor de <strong class="underline">${wasteSummary}</strong> en <strong>${locationLabel}</strong> está llenándose y debe ser prontamente vaciado.</p>
        <p class="mt-1.5 text-[11px] text-red-200">📧 Notificación automática al equipo administrador.</p>
      </div>
      <button onclick="this.parentElement.remove()" class="text-red-200 hover:text-white p-1 text-base leading-none">&times;</button>
    `;

    document.body.appendChild(toast);

    setTimeout(() => {
      toast.classList.remove('animate-bounce');
    }, 3000);

    setTimeout(() => {
      if (document.body.contains(toast)) {
        toast.remove();
      }
    }, 12000);
  }
}
