package c;
import b.Holder;
public class Consumer {
  int read(Holder h) {
    int value = h.repo.count; // @rename indirect_consumer_field_refs safe
    return value + h.repo.count; // @ref indirect_consumer_field_refs
  }
}
