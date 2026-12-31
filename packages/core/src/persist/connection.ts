/** Invalidate a cached open after a transient failure or browser-initiated close. */
export function watchConnection(opening: Promise<IDBDatabase>, forget: () => void): void {
  void opening.then((database) => {
    database.onversionchange = () => {
      forget();
      database.close();
    };
    database.onclose = forget;
  }, forget);
}
