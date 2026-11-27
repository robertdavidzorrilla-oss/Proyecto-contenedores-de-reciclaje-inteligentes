// js/business/authService.js
import { AuthRepository } from '../data/authRepository.js';

export class AuthService {
  static currentUser = null;
  static currentRole = 'Usuario Común';

  /**
   * Valida credenciales e inicializa el perfil de usuario
   */
  static async login(email, password) {
    const authData = await AuthRepository.login(email, password);
    this.currentUser = authData.user;
    this.currentRole = await AuthRepository.getUserRole(authData.user.id);
    
    return {
      user: this.currentUser,
      role: this.currentRole
    };
  }

  /**
   * Cierra la sesión activa
   */
  static async logout() {
    this.currentUser = null;
    this.currentRole = 'Usuario Común';
    return await AuthRepository.logout();
  }

  /**
   * Obtiene el rol de un usuario
   */
  static async getUserRole(userId) {
    return await AuthRepository.getUserRole(userId);
  }

  /**
   * Envía correo de restablecimiento con respuesta genérica (Requisito 8)
   */
  static async resetPassword(email) {
    return await AuthRepository.requestPasswordReset(email);
  }

  /**
   * Retorna si el usuario activo tiene rol de Administrador
   */
  static isAdmin() {
    return this.currentRole === 'Administrador';
  }

  /**
   * Registrar/Agregar nuevo usuario desde panel admin (Requisito 7)
   */
  static async createNewUser(email, password, role) {
    if (!this.isAdmin()) {
      throw new Error('Acceso no autorizado: Solo administradores pueden agregar usuarios.');
    }
    if (!password || password.length < 6) {
      throw new Error('La contraseña debe tener al menos 6 caracteres.');
    }
    return await AuthRepository.addUser(email, password, role);
  }

  /**
   * Establece o actualiza la contraseña del usuario (restablecimiento)
   */
  static async setPassword(newPassword) {
    return await AuthRepository.updatePassword(newPassword);
  }

  /**
   * Obtiene todos los usuarios registrados para la gestión de roles
   */
  static async getAllUsers() {
    if (!this.isAdmin()) {
      throw new Error('Acceso no autorizado: Solo administradores pueden ver los usuarios.');
    }
    return await AuthRepository.getAllUsers();
  }

  /**
   * Otorga o revoca roles a usuarios (ascender a Administrador o descender a Usuario Común)
   */
  static async updateUserRole(userId, newRole) {
    if (!this.isAdmin()) {
      throw new Error('Acceso no autorizado: Solo administradores pueden cambiar roles.');
    }
    return await AuthRepository.updateUserRole(userId, newRole);
  }

  /**
   * Obtiene las solicitudes pendientes para el administrador
   */
  static async getPendingRequests() {
    if (!this.isAdmin()) {
      throw new Error('Acceso no autorizado: Solo administradores pueden ver las solicitudes.');
    }
    return await AuthRepository.getPendingRequests();
  }

  /**
   * Obtiene la cantidad de solicitudes pendientes
   */
  static async getPendingRequestsCount() {
    if (!this.isAdmin()) return 0;
    return await AuthRepository.getPendingRequestsCount();
  }

  /**
   * Aceptar o rechazar solicitudes (Requisito 10)
   */
  static async handleRequest(requestId, action) {
    if (!this.isAdmin()) {
      throw new Error('Acceso restringido: Solo administradores pueden gestionar solicitudes.');
    }
    const status = action === 'approve' ? 'aprobado' : 'rechazado';
    return await AuthRepository.resolveRequest(requestId, status);
  }
}
