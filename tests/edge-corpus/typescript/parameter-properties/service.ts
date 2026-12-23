export class Repository {
  save(value: number) { return value; } // @def save @coverage save complete
}

export class Decoy {
  save(value: number) { return -value; }
}

export class Service {
  constructor(readonly repository: Repository) { // @def repository @coverage repository partial
    repository.save(1); // @ref repository @goto repository @ref save
  }

  run() {
    return this.repository.save(2); // @ref repository @goto repository @ref save @goto save
  }

  unpack() {
    const { repository } = this; // @not-ref repository
    return repository;
  }
}

export function useDecoy(repository: Decoy) {
  return repository.save(3); // @not-ref repository @not-ref save
}
