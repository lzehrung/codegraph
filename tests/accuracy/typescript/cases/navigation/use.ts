import { format, Round } from "./index";
import * as shapes from "./shapes";
import { missing } from "not-installed";

const circle = new Round(2);
const radius = 1;
const options = { radius, label: "x" };

export function total(shape: shapes.Shape, field: shapes.Field): number {
  missing.area();
  [1].map((value) => value);
  return shape.area() + circle.area() + field.area() + options.radius;
}

format(options.label);

export function watch(stream: string, done: (stream: number) => void) {
  done(stream.length);
}
