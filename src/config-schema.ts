import path from "node:path";
import { z } from "zod";

const stringArraySchema = z.array(z.string().trim().min(1));

const languageExtensionsSchema = z.record(z.string().trim().min(1), z.string().trim().min(1));

const cacheLocationSchema = z
  .string()
  .trim()
  .refine(
    (location) => location === "project" || location === "repo" || location === "user" || path.isAbsolute(location),
    {
      message: 'Cache location must be "project", "repo", "user", or an absolute path.',
    },
  );

const codegraphConfigSchema = z
  .object({
    discovery: z
      .object({
        includeGlobs: stringArraySchema.optional(),
        ignoreGlobs: stringArraySchema.optional(),
        useGitignore: z.boolean().optional(),
      })
      .strict()
      .optional(),
    languages: z
      .object({
        extensions: languageExtensionsSchema.optional(),
      })
      .strict()
      .optional(),
    graph: z
      .object({
        resolutionHints: stringArraySchema.optional(),
      })
      .strict()
      .optional(),
    cache: z
      .object({
        location: cacheLocationSchema,
      })
      .optional(),
  })
  .strict();

export type ParsedCodegraphConfig = z.infer<typeof codegraphConfigSchema>;

/** The configuration that `value` spells; throws an error that names every invalid field. */
export function parseCodegraphConfig(value: unknown): ParsedCodegraphConfig {
  const parsed = codegraphConfigSchema.safeParse(value);
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  return parsed.data;
}
