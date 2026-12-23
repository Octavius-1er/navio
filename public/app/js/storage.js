// Accès à localStorage qui n’échoue jamais : la mémoire fait foi, le disque suit quand il le peut.
export const PREFIX = "navio.";

export class Storage {
  /** @param {{area?: () => globalThis.Storage, temporary?: boolean, onProblem?: (kind: "full"|"unavailable") => void}} options */
  constructor({ area = () => globalThis.localStorage, temporary = false, onProblem = () => {} } = {}) {
    this.temporary = temporary;
    this.onProblem = onProblem;
    this.area = null;
    this.reported = false;
    try {
      const found = area();
      found.getItem(PREFIX); // Peut lever une erreur si les cookies sont bloqués.
      this.area = found;
    } catch { /* stockage bloqué : on reste en mémoire */ }
    this.available = Boolean(this.area);
  }

  read(name) {
    try { return JSON.parse(this.area?.getItem(PREFIX + name) ?? "null"); } catch { return null; }
  }

  /** Renvoie false si la valeur n’a pas pu être enregistrée. */
  write(name, value) {
    if (this.temporary) return true;
    try {
      if (!this.area) throw new Error("unavailable");
      this.area.setItem(PREFIX + name, JSON.stringify(value));
      this.reported = false;
      return true;
    } catch {
      return false;
    }
  }

  /** Prévient l’utilisateur une seule fois par incident. */
  report() {
    if (this.reported) return;
    this.reported = true;
    this.onProblem(this.area ? "full" : "unavailable");
  }

  /** Efface toutes les clés navio.*, y compris celles d’autres modules. */
  clear() {
    try {
      const keys = Array.from({ length: this.area?.length ?? 0 }, (_, i) => this.area.key(i));
      for (const key of keys) if (key?.startsWith(PREFIX)) this.area.removeItem(key);
      return true;
    } catch { return false; }
  }
}
