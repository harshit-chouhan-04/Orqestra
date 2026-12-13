import { ResourceHeader } from "@/components/ResourceHeader";
import { InstanceExperimentalSettings } from "../InstanceExperimentalSettings";
import { InstanceGeneralSettings } from "../InstanceGeneralSettings";

/** Platform → Settings: the instance's general settings. */
export function AdminSettingsPage() {
  return (
    <>
      <ResourceHeader title="Settings" description="General settings for this instance." />
      <InstanceGeneralSettings embedded />
    </>
  );
}

/** Platform → Feature flags: experimental features for this instance. The settings page carries its own heading. */
export function AdminFlagsPage() {
  return <InstanceExperimentalSettings />;
}
