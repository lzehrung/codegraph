package a;
public class Repo {
  public int count; // @def indirect_consumer_field_refs=count @coverage indirect_consumer_field_refs complete
}

class Decoy { int count; } // @def indirect_consumer_field_refs_decoy=count
