// Bus d’événements de l’application. Voir ARCHITECTURE.md.
class Bus extends EventTarget {
  emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  /** Appelle fn(detail) à chaque événement. Renvoie une fonction de désabonnement. */
  on(name, fn) {
    const listener = (event) => fn(event.detail);
    this.addEventListener(name, listener);
    return () => this.removeEventListener(name, listener);
  }
}

export const bus = new Bus();
