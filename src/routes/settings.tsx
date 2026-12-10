import { createFileRoute } from "@tanstack/react-router";
import { getVersion } from "@tauri-apps/api/app";
import { z } from "zod";
import SettingsPage from "@/components/settings/SettingsPage";

const searchSchema = z.object({
  /** Category to open on; an unknown one is dropped rather than showing an empty page. */
  tab: z
    .enum([
      "board",
      "inputs",
      "anarchy",
      "appearance",
      "sound",
      "keybinds",
      "directories",
      "repertoire",
      "aiCoach",
      "privacy",
    ])
    .optional()
    .catch(undefined),
});

export const Route = createFileRoute("/settings")({
  component: SettingsPage,
  validateSearch: searchSchema,
  loader: async ({ context: { loadDirs } }) => ({
    dirs: await loadDirs(),
    version: await getVersion(),
  }),
});
