import { type Init, read } from "./contract";

class Model implements Init { // @rename class_state unsafe
  state = 1; // @def class_state=state @coverage class_state partial
}

read(new Model());
read({
  get state() { return 1; }, // @def object_state=state @coverage object_state partial @rename object_state unsafe
});
