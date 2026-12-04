// js/data/deviceRepository.js
// Acceso a la tabla `dispositivos`: mapea cada ESP32 (device_id/MAC) con su
// ubicación actual. El trigger de Supabase usa este mapeo para asignar la
// ubicación a cada lectura, sin necesidad de reflashear el ESP32.
import { supabase } from './supabaseClient.js';

export class DeviceRepository {
  /**
   * Obtiene todos los dispositivos registrados
   */
  static async getAllDevices() {
    const { data, error } = await supabase
      .from('dispositivos')
      .select('*')
      .order('created_at', { ascending: true });

    if (error) throw error;
    return data || [];
  }

  /**
   * Registra o actualiza un dispositivo.
   * @param {{ device_id: string, nombre?: string, ubicacion?: string }} device
   */
  static async upsertDevice(device) {
    const payload = {
      device_id: String(device.device_id || '').trim().toUpperCase(),
      nombre: String(device.nombre || '').trim() || null,
      ubicacion: device.ubicacion === 'biblioteca' ? 'biblioteca' : 'laboratorios',
      updated_at: new Date().toISOString()
    };

    if (!payload.device_id) {
      throw new Error('El ID del dispositivo (MAC) es obligatorio.');
    }

    const { data, error } = await supabase
      .from('dispositivos')
      .upsert(payload, { onConflict: 'device_id' })
      .select();

    if (error) throw error;
    return data;
  }

  /**
   * Cambia únicamente la ubicación de un dispositivo.
   * @param {string} deviceId - MAC del ESP32
   * @param {'laboratorios'|'biblioteca'} location
   */
  static async updateLocation(deviceId, location) {
    const normalizedId = String(deviceId || '').trim().toUpperCase();
    const normalizedLocation = location === 'biblioteca' ? 'biblioteca' : 'laboratorios';

    if (!normalizedId) {
      throw new Error('El ID del dispositivo (MAC) es obligatorio.');
    }

    const { data, error } = await supabase
      .from('dispositivos')
      .update({
        ubicacion: normalizedLocation,
        updated_at: new Date().toISOString()
      })
      .eq('device_id', normalizedId)
      .select();

    if (error) throw error;
    return data;
  }
}
