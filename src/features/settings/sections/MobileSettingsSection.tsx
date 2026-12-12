/** Settings ▸ 手机访问 (`mobile`): header around MobilePanel. */
import { ArrowUpRight, Laptop } from "lucide-react";
import { MobilePanel } from "../../mobile/MobilePanel";
import { Button, SectionHeader, SettingRow, SettingsCard } from "../ui";
import { useT } from "../../../stores/language";
import { useUi } from "../../../stores/ui";
import { LID_MODE_SECTION, supportsLidMode } from "../lidModePlatform";

export function MobileSettingsSection() {
	const { t } = useT();
	return (
		<div className="space-y-4">
			<SectionHeader
				title={t("settingsSections.mobile.title")}
				description={t("settingsSections.mobile.description")}
			/>
			{supportsLidMode && (
				<SettingsCard>
					<SettingRow
						icon={Laptop}
						label={t("settings.nav.lidMode")}
						description={t("lidMode.mobileEntry")}
						control={<Button icon={ArrowUpRight} onClick={() => useUi.getState().openSettings(LID_MODE_SECTION)}>{t("lidMode.openSettings")}</Button>}
					/>
				</SettingsCard>
			)}
			<MobilePanel />
		</div>
	);
}
