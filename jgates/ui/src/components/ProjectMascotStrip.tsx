import { api } from "../api";
import type { MascotDomain, MascotSnapshot } from "../../../src/core/mascots/index";
import { useAsync } from "./common";
import { QualityMascotStrip, type MascotStripVariant } from "./QualityMascotStrip";

/**
 * The quality strip of the project's own profile, for the screens where categories are the subject but no plan is at
 * hand (Templates, the tools catalogue, the own-tool dialog). It asks for the configuration part of the plan, which reads
 * the engine facts from their cache, and holds its room while that answers. Configuration screens use the compact
 * layout (the default here); `selected` marks the category a screen filters by.
 */
export function ProjectMascotStrip({ onSelect, variant = "compact", selected }: { onSelect?: (domain: MascotDomain, ids: string[]) => void; variant?: MascotStripVariant; selected?: MascotDomain | null }) {
  const loaded = useAsync(() => api<{ mascots?: MascotSnapshot | null }>("GET", "/api/config/profile/plan"), "project-mascots");
  return <QualityMascotStrip snapshot={loaded.data?.mascots ?? null} loading={loaded.loading} variant={variant} {...(selected !== undefined ? { selected } : {})} {...(onSelect ? { onSelect } : {})} />;
}
