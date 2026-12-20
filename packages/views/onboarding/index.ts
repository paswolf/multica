export {
  OnboardingFlow,
  type OnboardingDestination,
  type OnboardingStep,
} from "./onboarding-flow";
export { CliInstallInstructions } from "./steps/cli-install-instructions";
export { CloudWaitlistExpand } from "./components/cloud-waitlist-expand";
// paswolf: the "How did you hear about Multica?" survey never opens. Web and
// desktop mount it through this barrel; source-backfill-modal.tsx and its tests
// stay as upstream wrote them.
export function SourceBackfillModal() {
  return null;
}
