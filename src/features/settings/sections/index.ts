/** Route map: nav section id → lazy section component (ids per `NAV_GROUPS`). */
import { lazy, type ComponentType } from "react";
import { LID_MODE_SECTION } from "../lidModePlatform";

const AboutSection = lazy(() => import("./AboutSection").then((m) => ({ default: m.AboutSection })));
const AdvancedSection = lazy(() => import("./AdvancedSection").then((m) => ({ default: m.AdvancedSection })));
const AutomationSection = lazy(() => import("./AutomationSection").then((m) => ({ default: m.AutomationSection })));
const RulesFilesSection = lazy(() => import("./RulesFilesSection").then((m) => ({ default: m.RulesFilesSection })));
const AppearanceSection = lazy(() => import("./AppearanceSection").then((m) => ({ default: m.AppearanceSection })));
const ContextWindowSection = lazy(() => import("./ContextWindowSection").then((m) => ({ default: m.ContextWindowSection })));
const FallbackSection = lazy(() => import("./FallbackSection").then((m) => ({ default: m.FallbackSection })));
const GeneralSection = lazy(() => import("./GeneralSection").then((m) => ({ default: m.GeneralSection })));
const GuideSection = lazy(() => import("./GuideSection").then((m) => ({ default: m.GuideSection })));
const DoctorSection = lazy(() => import("./InboxSection").then((m) => ({ default: m.DoctorSection })));
const InboxSection = lazy(() => import("./InboxSection").then((m) => ({ default: m.InboxSection })));
const McpSettingsSection = lazy(() => import("./McpSettingsSection").then((m) => ({ default: m.McpSettingsSection })));
const MobileSettingsSection = lazy(() => import("./MobileSettingsSection").then((m) => ({ default: m.MobileSettingsSection })));
const LidModeSection = lazy(() => import("./LidModeSection").then((m) => ({ default: m.LidModeSection })));
const NotificationsSection = lazy(() => import("./NotificationsSection").then((m) => ({ default: m.NotificationsSection })));
const FilesSection = lazy(() => import("./OmpPages").then((m) => ({ default: m.FilesSection })));
const HelperModelsSection = lazy(() => import("./OmpPages").then((m) => ({ default: m.HelperModelsSection })));
const MemorySection = lazy(() => import("./OmpPages").then((m) => ({ default: m.MemorySection })));
const ShellSection = lazy(() => import("./OmpPages").then((m) => ({ default: m.ShellSection })));
const SkillsSection = lazy(() => import("./OmpPages").then((m) => ({ default: m.SkillsSection })));
const SubagentsSection = lazy(() => import("./OmpPages").then((m) => ({ default: m.SubagentsSection })));
const ThinkingSection = lazy(() => import("./OmpPages").then((m) => ({ default: m.ThinkingSection })));
const ToolsSection = lazy(() => import("./OmpPages").then((m) => ({ default: m.ToolsSection })));
const WebSection = lazy(() => import("./OmpPages").then((m) => ({ default: m.WebSection })));
const PluginsSettingsSection = lazy(() => import("./PluginsSettingsSection").then((m) => ({ default: m.PluginsSettingsSection })));
const PromptCompositionSection = lazy(() => import("./PromptCompositionSection").then((m) => ({ default: m.PromptCompositionSection })));
const PrivacySection = lazy(() => import("./PrivacySection").then((m) => ({ default: m.PrivacySection })));
const ProvidersSection = lazy(() => import("./ProvidersSection").then((m) => ({ default: m.ProvidersSection })));
const RolesSection = lazy(() => import("./RolesSection").then((m) => ({ default: m.RolesSection })));
const SessionsSection = lazy(() => import("./SessionsSection").then((m) => ({ default: m.SessionsSection })));
const ShortcutsSection = lazy(() => import("./ShortcutsSection").then((m) => ({ default: m.ShortcutsSection })));
const SpacesSection = lazy(() => import("./SpacesSection").then((m) => ({ default: m.SpacesSection })));
const StorageSection = lazy(() => import("./StorageSection").then((m) => ({ default: m.StorageSection })));

export const SECTION_COMPONENTS: Record<string, ComponentType> = {
	general: GeneralSection,
	shortcuts: ShortcutsSection,
	storage: StorageSection,
	appearance: AppearanceSection,
	notifications: NotificationsSection,
	privacy: PrivacySection,
	about: AboutSection,
	guide: GuideSection,
	providers: ProvidersSection,
	"omp-roles": RolesSection,
	thinking: ThinkingSection,
	"helper-models": HelperModelsSection,
	"model-fallback": FallbackSection,
	"context-window": ContextWindowSection,
	spaces: SpacesSection,
	sessions: SessionsSection,
	automations: AutomationSection,
	inbox: InboxSection,
	doctor: DoctorSection,
	"agents-md": RulesFilesSection,
	"prompt-composition": PromptCompositionSection,
	tools: ToolsSection,
	files: FilesSection,
	shell: ShellSection,
	subagents: SubagentsSection,
	memory: MemorySection,
	skills: SkillsSection,
	mobile: MobileSettingsSection,
	[LID_MODE_SECTION]: LidModeSection,
	mcp: McpSettingsSection,
	plugins: PluginsSettingsSection,
	web: WebSection,
	advanced: AdvancedSection,
};
