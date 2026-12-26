// Repeatable T3 Code -> T3 Code S copy branding pass across upstream upgrades.
// --apply (default): rewrites BRAND_COPY_FILES.
// --check: checks BRAND_COPY_FILES AND full-scans apps/{web,desktop,mobile}/src/**/*.{ts,tsx}
// (excluding tests and i18n/locales) against scripts/t3s/brand-ignore.json.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import product from "../t3-code-s.config.json" with { type: "json" };
import ignoreConfig from "./t3s/brand-ignore.json" with { type: "json" };

const checkOnly = process.argv.includes("--check");
const root = NodeURL.fileURLToPath(new URL("../", import.meta.url));
const brandPattern = /T3 Code(?! S)/g;
const brandLineTest = /T3 Code(?! S)/;

const BRAND_COPY_FILES = [
  "apps/desktop/src/app/DesktopApp.ts",
  "apps/desktop/src/app/DesktopAppActivation.ts",
  "apps/desktop/src/app/DesktopAppActivationBroker.ts",
  "apps/desktop/src/app/DesktopCliCommand.ts",
  "apps/desktop/src/app/DesktopCustomFrontend.ts",
  "apps/desktop/src/app/DesktopEnvironment.ts",
  "apps/desktop/src/app/DesktopExitChildren.test.ts",
  "apps/desktop/src/app/DesktopLinuxUrlHandler.ts",
  "apps/desktop/src/app/DesktopStartupRecovery.ts",
  "apps/desktop/src/app/DesktopWaylandOutputWorker.ts",
  "apps/desktop/src/backend/DesktopBackendManager.ts",
  "apps/desktop/src/backend/DesktopBackendPool.ts",
  "apps/desktop/src/backend/DesktopHomeOwner.ts",
  "apps/desktop/src/backend/DesktopLocalEnvironmentAuth.ts",
  "apps/desktop/src/electron/ElectronClipboard.ts",
  "apps/desktop/src/electron/ElectronShell.ts",
  "apps/desktop/src/electron/ElectronWindow.test.ts",
  "apps/desktop/src/electron/WindowsForeground.ts",
  "apps/desktop/src/electron/WindowsForegroundFocusThread.test.ts",
  "apps/desktop/src/ipc/methods/copyFile.ts",
  "apps/desktop/src/permissions/MacPermissionHelper.ts",
  "apps/desktop/src/preview/BrowserImport/BrowserImport.test.ts",
  "apps/desktop/src/preview/BrowserSession.test.ts",
  "apps/desktop/src/preview/BrowserSession.ts",
  "apps/desktop/src/snapShot/ActiveWindow.test.ts",
  "apps/desktop/src/snapShot/DesktopSnapShot.ts",
  "apps/desktop/src/snapShot/GnomeCaptureSetup.ts",
  "apps/desktop/src/snapShot/HyprlandSnapShot.ts",
  "apps/desktop/src/snapShot/LinuxSnapShot.test.ts",
  "apps/desktop/src/snapShot/LinuxSnapShot.ts",
  "apps/desktop/src/snapShot/NiriCaptureShortcut.ts",
  "apps/desktop/src/snapShot/NiriSnapShot.test.ts",
  "apps/desktop/src/snapShot/NiriSnapShot.ts",
  "apps/desktop/src/snapShot/PortalCaptureShortcut.ts",
  "apps/desktop/src/snapShot/SnapShotTransition.ts",
  "apps/desktop/src/ssh/DesktopSshEnvironment.ts",
  "apps/desktop/src/ssh/DesktopSshPasswordPrompts.ts",
  "apps/desktop/src/telemetry/DesktopTelemetryPublisher.test.ts",
  "apps/desktop/src/updates/DesktopUpdatePolicy.ts",
  "apps/desktop/src/updates/DesktopUpdates.ts",
  "apps/desktop/src/window/DesktopApplicationMenu.test.ts",
  "apps/desktop/src/window/DesktopApplicationMenu.ts",
  "apps/desktop/src/window/DesktopFrontendPages.ts",
  "apps/desktop/src/wsl/DesktopWslBackend.test.ts",
  "apps/desktop/src/wsl/DesktopWslBackend.ts",
  "apps/desktop/src/wsl/DesktopWslEnvironment.ts",
  "apps/desktop/src/wsl/wslCliCommand.ts",
  "apps/mobile/src/features/agent-awareness/remoteRegistration.test.ts",
  "apps/mobile/src/features/agent-awareness/remoteRegistration.ts",
  "apps/mobile/src/features/browser/LocalPreviewRouteScreen.tsx",
  "apps/mobile/src/features/browser/TunnelWebView.tsx",
  "apps/mobile/src/features/cloud/ConnectOnboardingRouteScreen.tsx",
  "apps/mobile/src/features/cloud/HostRequestsSection.tsx",
  "apps/mobile/src/features/connection/ConnectDeviceApprovalCoordinator.tsx",
  "apps/mobile/src/features/connection/WelcomeRouteScreen.tsx",
  "apps/mobile/src/features/diagnostics/SettingsDiagnosticsRouteScreen.tsx",
  "apps/mobile/src/features/diagnostics/crash-log-model.ts",
  "apps/mobile/src/features/home/HomeRouteScreen.tsx",
  "apps/mobile/src/features/home/HostPressurePill.tsx",
  "apps/mobile/src/features/issues/IssuesScreen.tsx",
  "apps/mobile/src/features/layout/workspace/ListSearchToolbar.android.tsx",
  "apps/mobile/src/features/layout/workspace/WorkspaceListHeader.android.tsx",
  "apps/mobile/src/features/layout/workspace/WorkspaceListHeader.types.ts",
  "apps/mobile/src/features/layout/workspace/WorkspaceRootScreen.tsx",
  "apps/mobile/src/features/read-aloud/playback.ts",
  "apps/mobile/src/features/settings/AddProviderSheet.tsx",
  "apps/mobile/src/features/settings/McpServerSheet.tsx",
  "apps/mobile/src/features/settings/OutdatedServerUpdateSection.tsx",
  "apps/mobile/src/features/settings/ProviderProgram.tsx",
  "apps/mobile/src/features/settings/ProviderUsageAccess.tsx",
  "apps/mobile/src/features/settings/ReadAloudSection.tsx",
  "apps/mobile/src/features/settings/SettingsAboutRouteScreen.tsx",
  "apps/mobile/src/features/settings/SettingsEnvironmentDetailRouteScreen.tsx",
  "apps/mobile/src/features/settings/SettingsNotificationsRouteScreen.tsx",
  "apps/mobile/src/features/settings/SettingsProviderRouteScreen.tsx",
  "apps/mobile/src/features/settings/SettingsScheduledTasksRouteScreen.tsx",
  "apps/mobile/src/features/settings/SettingsServerControlsRouteScreen.tsx",
  "apps/mobile/src/features/settings/SettingsToolsServerRouteScreen.tsx",
  "apps/mobile/src/features/settings/SettingsVoiceRouteScreen.tsx",
  "apps/mobile/src/features/settings/ThreadSettingsSections.tsx",
  "apps/mobile/src/features/settings/VoiceModelSection.tsx",
  "apps/mobile/src/features/settings/components/DatabaseStorageNotice.tsx",
  "apps/mobile/src/features/settings/components/SourceControlSignInSection.tsx",
  "apps/mobile/src/features/settings/environmentUpdateCheck.ts",
  "apps/mobile/src/features/showcase/showcaseAgentActivity.ts",
  "apps/mobile/src/features/threads/McpAppWebView.tsx",
  "apps/mobile/src/features/threads/McpSignInSheet.tsx",
  "apps/mobile/src/features/threads/PendingApprovalCard.tsx",
  "apps/mobile/src/features/threads/ThreadComposer.tsx",
  "apps/mobile/src/features/threads/ThreadFeed.tsx",
  "apps/mobile/src/features/threads/ThreadNavigationSidebar.tsx",
  "apps/mobile/src/features/threads/ThreadQueueControl.tsx",
  "apps/mobile/src/features/threads/ThreadRouteScreen.tsx",
  "apps/mobile/src/features/threads/guestMessageStyle.tsx",
  "apps/mobile/src/features/threads/new-task-project-selection.test.ts",
  "apps/mobile/src/features/threads/use-composer-command-menu.ts",
  "apps/mobile/src/features/threads/useStartSideChat.ts",
  "apps/mobile/src/features/usage/UsageAccessCard.tsx",
  "apps/mobile/src/features/voice-input/voiceDestination.ts",
  "apps/mobile/src/features/wrapped/WrappedRouteScreen.tsx",
  "apps/mobile/src/lib/authClientMetadata.ts",
  "apps/mobile/src/lib/mobileTheme.ts",
  "apps/mobile/src/state/use-thread-composer-state.ts",
  "apps/mobile/src/widgets/agentActivityWidgetTimeline.test.ts",
  "apps/mobile/src/widgets/agentActivityWidgetTimeline.ts",
  "apps/web/index.html",
  "apps/web/public/manifest.webmanifest",
  "apps/web/src/authBootstrap.test.ts",
  "apps/web/src/cloud/relayClientInstall.ts",
  "apps/web/src/components/BranchToolbarBranchSelector.tsx",
  "apps/web/src/components/ChatView.tsx",
  "apps/web/src/components/CommandPalette.logic.test.ts",
  "apps/web/src/components/CommandPalette.tsx",
  "apps/web/src/components/DiffPanel.tsx",
  "apps/web/src/components/EnvironmentContextChip.tsx",
  "apps/web/src/components/GitHubStarPrompt.tsx",
  "apps/web/src/components/HostedEmptyState.tsx",
  "apps/web/src/components/RightPanelTabs.tsx",
  "apps/web/src/components/ServerUpdateAction.tsx",
  "apps/web/src/components/T3AppIcon.tsx",
  "apps/web/src/components/auth/ConnectAgentSurface.tsx",
  "apps/web/src/components/chat/McpAppFrame.browser.test.tsx",
  "apps/web/src/components/chat/McpSignInAction.tsx",
  "apps/web/src/components/chat/McpSignInCard.tsx",
  "apps/web/src/components/chat/MessagesTimeline.browser.test.tsx",
  "apps/web/src/components/chat/MessagesTimeline.logic.test.ts",
  "apps/web/src/components/chat/MessagesTimeline.logic.ts",
  "apps/web/src/components/chat/QueuedRunsControl.browser.test.tsx",
  "apps/web/src/components/chat/QueuedRunsControl.tsx",
  "apps/web/src/components/chat/RightPanelSurfaceContent.tsx",
  "apps/web/src/components/chat/ThreadActivityAnnouncer.browser.test.tsx",
  "apps/web/src/components/chat/ThreadDetailsMachineLoad.tsx",
  "apps/web/src/components/chat/ThreadDetailsPanel.browser.test.tsx",
  "apps/web/src/components/chat/TimelineAssistantRows.tsx",
  "apps/web/src/components/chat/TimelinePendingApprovalRow.tsx",
  "apps/web/src/components/chat/TimelineUserMessageRow.tsx",
  "apps/web/src/components/chat/TriageDraftHero.tsx",
  "apps/web/src/components/chat/guestMessageStyle.tsx",
  "apps/web/src/components/chat/turnDetailAnnouncement.test.ts",
  "apps/web/src/components/chat/turnDetailAnnouncement.ts",
  "apps/web/src/components/chat/useComposerMenuItems.ts",
  "apps/web/src/components/chat/useSystemComposerBanners.tsx",
  "apps/web/src/components/clerk/MobileClientsUserProfilePage.logic.ts",
  "apps/web/src/components/clerk/MobileClientsUserProfilePage.tsx",
  "apps/web/src/components/cloud/HostRequests.tsx",
  "apps/web/src/components/cloud/RelayClientInstallDialog.tsx",
  "apps/web/src/components/desktop/DesktopWebLinkCoordinator.browser.test.tsx",
  "apps/web/src/components/desktop/SshPasswordPromptDialog.tsx",
  "apps/web/src/components/issue/IssuesPage.tsx",
  "apps/web/src/components/mcp/UseInAnotherAppDialog.tsx",
  "apps/web/src/components/mcp/mcpGate.test.ts",
  "apps/web/src/components/onboarding/DesktopSignInStep.tsx",
  "apps/web/src/components/onboarding/FirstRunGate.tsx",
  "apps/web/src/components/onboarding/WelcomePage.import.browser.test.tsx",
  "apps/web/src/components/onboarding/WelcomePage.tsx",
  "apps/web/src/components/preview/PreviewPanel.tsx",
  "apps/web/src/components/preview/PreviewView.tsx",
  "apps/web/src/components/promptLinks/HostedPromptLinkLanding.tsx",
  "apps/web/src/components/promptLinks/NewThreadLinkView.tsx",
  "apps/web/src/components/promptLinks/linkedPrompt.ts",
  "apps/web/src/components/pullRequest/PullRequestsPage.tsx",
  "apps/web/src/components/settings/AddCodexAccountDialog.tsx",
  "apps/web/src/components/settings/AddProviderInstanceDialog.tsx",
  "apps/web/src/components/settings/BrowserImportWizard.tsx",
  "apps/web/src/components/settings/CaptureShortcutConfig.tsx",
  "apps/web/src/components/settings/ChatGptWelcomeCoordinator.tsx",
  "apps/web/src/components/settings/CliCommandSettingsRow.tsx",
  "apps/web/src/components/settings/CodexSetupSection.tsx",
  "apps/web/src/components/settings/ConnectionsSettings.tsx",
  "apps/web/src/components/settings/DatabaseStorageNotice.tsx",
  "apps/web/src/components/settings/IntegrationsSettings.tsx",
  "apps/web/src/components/settings/KeybindingsSettings.tsx",
  "apps/web/src/components/settings/LabsSettingsPanel.tsx",
  "apps/web/src/components/settings/LinkedEnvironmentsSettings.tsx",
  "apps/web/src/components/settings/LocalEnvironmentSetting.tsx",
  "apps/web/src/components/settings/McpServerDialog.tsx",
  "apps/web/src/components/settings/MultipleAccountsNote.tsx",
  "apps/web/src/components/settings/NotificationSettings.tsx",
  "apps/web/src/components/settings/ProjectSettingsPanel.logic.test.ts",
  "apps/web/src/components/settings/ProviderInstanceDetail.tsx",
  "apps/web/src/components/settings/ProviderSettingsForm.tsx",
  "apps/web/src/components/settings/ProviderSettingsPanel.tsx",
  "apps/web/src/components/settings/ProviderSetupSection.tsx",
  "apps/web/src/components/settings/ReadAloudSettingsSection.tsx",
  "apps/web/src/components/settings/RenameEnvironmentDialog.tsx",
  "apps/web/src/components/settings/SavedEnvironmentRows.tsx",
  "apps/web/src/components/settings/ScheduledTasksSettings.tsx",
  "apps/web/src/components/settings/SecretsSettings.tsx",
  "apps/web/src/components/settings/SettingsPanels.logic.ts",
  "apps/web/src/components/settings/SettingsPanels.tsx",
  "apps/web/src/components/settings/SnapShotSettings.logic.test.ts",
  "apps/web/src/components/settings/SnapShotSettings.tsx",
  "apps/web/src/components/settings/SnapShotSetupDialog.tsx",
  "apps/web/src/components/settings/ThemeImportDialog.browser.test.tsx",
  "apps/web/src/components/settings/ThemeImportDialog.tsx",
  "apps/web/src/components/settings/ThemePreviewCircles.tsx",
  "apps/web/src/components/settings/ToolsSettingsPanel.tsx",
  "apps/web/src/components/settings/UpdateTrackSwitchDialog.tsx",
  "apps/web/src/components/settings/scheduledTasksSettings.logic.test.ts",
  "apps/web/src/components/settings/scopedSettings.test.ts",
  "apps/web/src/components/settings/scopedSettings.ts",
  "apps/web/src/components/settings/settingsScope.test.ts",
  "apps/web/src/components/settings/settingsScopeNavigation.test.ts",
  "apps/web/src/components/settings/settingsSearch.ts",
  "apps/web/src/components/sidebar/SidebarFolderDrop.tsx",
  "apps/web/src/components/sidebar/SidebarHostPressureWarning.tsx",
  "apps/web/src/components/sidebar/SidebarUpdatePill.browser.test.tsx",
  "apps/web/src/components/sidebar/SidebarUpdatePill.tsx",
  "apps/web/src/components/sidebar/UpdateEverythingDialog.tsx",
  "apps/web/src/components/sidebar/updateEverything.logic.test.ts",
  "apps/web/src/components/sidebar/updateEverything.logic.ts",
  "apps/web/src/components/sidebar/updateEverythingRun.tsx",
  "apps/web/src/components/ui/standalone-page.tsx",
  "apps/web/src/components/usage/UsageAccessDialog.tsx",
  "apps/web/src/components/usage/UsageLimitsPooled.tsx",
  "apps/web/src/components/workflows/WorkflowsPage.tsx",
  "apps/web/src/components/wrapped/WrappedPage.tsx",
  "apps/web/src/components/wrapped/slides.tsx",
  "apps/web/src/components/wrapped/stage.tsx",
  "apps/web/src/connection/clientMetadata.ts",
  "apps/web/src/connection/platform.ts",
  "apps/web/src/desktopAppActivation.ts",
  "apps/web/src/hooks/useOpenLocalWorkspace.ts",
  "apps/web/src/hooks/useStartTriage.ts",
  "apps/web/src/index.css",
  "apps/web/src/lib/assistantTextSelection.test.ts",
  "apps/web/src/lib/bootError.ts",
  "apps/web/src/lib/telemetryFleet.logic.ts",
  "apps/web/src/onboarding/welcomePage.logic.ts",
  "apps/web/src/shortcuts/chatRouteCommands.ts",
  "apps/web/src/versionSkew.test.ts",
  "apps/web/src/versionSkew.ts",
  "packages/client-runtime/src/connection/compatibility.ts",
  "packages/client-runtime/src/connection/diagnosis.test.ts",
  "packages/client-runtime/src/connection/diagnosis.ts",
  "packages/client-runtime/src/connection/errors.ts",
  "packages/client-runtime/src/connection/hostFreeze.ts",
  "packages/client-runtime/src/connection/model.ts",
  "packages/client-runtime/src/connection/onboarding.ts",
  "packages/client-runtime/src/connection/outdatedHostUpdate.ts",
  "packages/client-runtime/src/contractLabels.ts",
  "packages/client-runtime/src/device/stream.test.ts",
  "packages/client-runtime/src/relay/errorPresentation.ts",
  "packages/client-runtime/src/state/peerPairingCode.ts",
  "packages/client-runtime/src/state/projectGrouping.test.ts",
  "packages/client-runtime/src/state/projectRemoval.ts",
  "packages/client-runtime/src/state/pullRequestDiffHttp.ts",
  "packages/client-runtime/src/state/threadRequests.test.ts",
  "packages/client-runtime/src/state/threadRequests.ts",
  "packages/client-runtime/src/state/usageAccess.ts",
  "packages/client-runtime/src/userMessage.test.ts",
  "packages/client-runtime/src/userMessage.ts",
  "packages/shared/src/FeatureFlags.ts",
  "packages/shared/src/codexAuthCallback.ts",
  "packages/shared/src/managedPolicyFile.ts",
  "packages/shared/src/markdownPipeline.test.ts",
  "packages/shared/src/nodeRuntime.test.ts",
  "packages/shared/src/otelEnvironment.ts",
  "packages/shared/src/paletteSearch.test.ts",
  "packages/shared/src/promptLinksCopy.ts",
  "packages/shared/src/relayClient.ts",
  "packages/shared/src/themeCss.ts",
  "packages/shared/src/threadLinks.ts",
  "packages/shared/src/usageLimits.test.ts",
  "packages/shared/src/usageLimits.ts",
];

const EXCLUDED_DIRS = new Set(["i18n", "locales", "translations", "__tests__"]);
const FULL_SCAN_ROOTS = ["apps/web/src", "apps/desktop/src", "apps/mobile/src"];

const ignoreByFile = new Map();
for (const entry of ignoreConfig.entries) {
  const list = ignoreByFile.get(entry.file) ?? [];
  list.push(entry.contains);
  ignoreByFile.set(entry.file, list);
}

async function collectFullScanFiles(relDir, out) {
  const absDir = NodePath.join(root, relDir);
  const entries = await NodeFSP.readdir(absDir, { withFileTypes: true }).catch((err) => {
    if (err && err.code === "ENOENT") return [];
    throw err;
  });
  for (const ent of entries) {
    if (ent.isDirectory()) {
      if (EXCLUDED_DIRS.has(ent.name)) continue;
      await collectFullScanFiles(`${relDir}/${ent.name}`, out);
    } else if (/\.(ts|tsx)$/.test(ent.name) && !/\.(test|spec)\.(ts|tsx)$/.test(ent.name)) {
      out.push(`${relDir}/${ent.name}`);
    }
  }
}

function applyBrandingToContent(rel, before) {
  const allowedSubstrings = ignoreByFile.get(rel) ?? [];
  if (allowedSubstrings.length === 0) {
    return before.replace(brandPattern, product.name);
  }
  return before
    .split("\n")
    .map((line) =>
      allowedSubstrings.some((sub) => line.includes(sub))
        ? line
        : line.replace(brandPattern, product.name),
    )
    .join("\n");
}

let changed = 0;
let missing = 0;
for (const rel of BRAND_COPY_FILES) {
  const full = NodePath.join(root, rel);
  const before = await NodeFSP.readFile(full, "utf8").catch((err) => {
    if (err && err.code === "ENOENT") return null;
    throw err;
  });
  if (before === null) {
    missing += 1;
    console.warn("Skipped missing file:", rel);
    continue;
  }
  const after = applyBrandingToContent(rel, before);
  if (after !== before) {
    changed += 1;
    if (checkOnly) {
      console.error("Unbranded copy in:", rel);
    } else {
      await NodeFSP.writeFile(full, after, "utf8");
    }
  }
}

let fullScanViolations = 0;
let scannedFilesCount = 0;
if (checkOnly) {
  const scanFiles = [];
  for (const dir of FULL_SCAN_ROOTS) {
    await collectFullScanFiles(dir, scanFiles);
  }
  scannedFilesCount = scanFiles.length;
  for (const rel of scanFiles) {
    const content = await NodeFSP.readFile(NodePath.join(root, rel), "utf8");
    if (!brandLineTest.test(content)) continue;
    const allowedSubstrings = ignoreByFile.get(rel) ?? [];
    const lines = content.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!brandLineTest.test(line)) continue;
      if (allowedSubstrings.some((sub) => line.includes(sub))) continue;
      fullScanViolations += 1;
      console.error(`Unbranded source line: ${rel}:${index + 1}: ${line.trim()}`);
    }
  }
}

console.log(
  checkOnly
    ? `t3-code-s-brand (check): ${changed} listed file(s) need updates, ${fullScanViolations} full-scan violation(s) across ${scannedFilesCount} source files (${missing} missing).`
    : `t3-code-s-brand (apply): ${changed} file(s) updated (${missing} missing).`,
);
if (checkOnly && (changed > 0 || fullScanViolations > 0)) {
  process.exitCode = 1;
}
