// @ts-check
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import { base, favicon, listPages, repository, sidebar, site } from "./pages.config.mjs";

// Pages come from the repository Markdown through scripts/sync-docs.mjs, which also sets each
// page's edit link to its source file.
export default defineConfig({
  site,
  base,
  integrations: [
    starlight({
      title: "Codegraph",
      favicon: `/${favicon}`,
      social: [{ icon: "github", label: "GitHub", href: repository }],
      sidebar: sidebar(listPages()),
      customCss: ["./src/styles/custom.css"],
    }),
  ],
});
