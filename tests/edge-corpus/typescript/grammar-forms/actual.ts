export async function importActual<T>(path: string): Promise<T> { // @def importActual=importActual
  return path as T;
}
