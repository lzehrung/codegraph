import { afterAll } from "vitest";
import { removeTmpDirs } from "../helpers/filesystem.js";

afterAll(removeTmpDirs);
