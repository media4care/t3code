import { useGT, useMessages } from "gt-react-native";
import { useActiveNewTask } from "../../../state/active-new-task";
import {
  enabledNavigationTabs,
  selectedNavigationTab,
  visibleNavigationTabs,
} from "./navigation-tab-order";
import { Toolbar } from "../../../components/ui/Toolbar";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import {
  NAVIGATION_TAB_ICONS,
  WORKSPACE_TAB_LABELS,
  useNavigationTabOrder,
  useHiddenNavigationTabs,
} from "./navigation-tabs";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useFloatingWorkspaceTabs, useSidebarWorkspaceTabs } from "./useSystemWorkspaceTabBar";
import { useWorkspaceCompose } from "./useWorkspaceCompose";
import {
  RELEASES_REJECTED_BADGE,
  rejectedTabLabel,
  releasesBadgeTab,
  useReleasesRejected,
} from "../../releases/releaseRejections";

const PULL_REQUEST_ICON = require("../../../../assets/icons/pull-request.png");
const REJECTED_BADGE = { value: RELEASES_REJECTED_BADGE };
const ISSUE_ICON = require("../../../../assets/icons/issue.png");

export function WorkspaceTabToolbarButtons() {
  const gt = useGT();
  const m = useMessages();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const workspace = useWorkspaceTabs()!;
  const selectTab = useSelectWorkspaceTab();
  const selected = selectedNavigationTab(
    order,
    workspace.state.selectedTab,
    workspace.settingsOpen,
    hidden,
  );
  const selectedTint = useControlTheme().colors["--color-primary"];
  const tabs = visibleNavigationTabs(order, hidden);
  const badgedTab = useReleasesRejected()
    ? releasesBadgeTab(tabs, enabledNavigationTabs(order, hidden))
    : null;
  return (
    <>
      {tabs.map((tab) => (
        <Toolbar.Button
          key={tab}
          identifier={`workspace-tab-${tab}`}
          accessibilityLabel={
            badgedTab === tab
              ? rejectedTabLabel(m(WORKSPACE_TAB_LABELS[tab]))
              : m(WORKSPACE_TAB_LABELS[tab])
          }
          badge={badgedTab === tab ? REJECTED_BADGE : undefined}
          icon={
            tab === "pullRequests"
              ? { type: "image", source: PULL_REQUEST_ICON, tinted: true }
              : tab === "issues"
                ? { type: "image", source: ISSUE_ICON, tinted: true }
                : NAVIGATION_TAB_ICONS[tab]
          }
          tintColor={selected === tab ? selectedTint : undefined}
          onPress={() => selectTab(tab)}
        />
      ))}
      <Toolbar.Button
        identifier="workspace-tab-settings"
        accessibilityLabel={
          badgedTab === "settings" ? rejectedTabLabel(gt`Settings`) : gt`Settings`
        }
        badge={badgedTab === "settings" ? REJECTED_BADGE : undefined}
        icon="gearshape"
        tintColor={selected === "settings" ? selectedTint : undefined}
        onPress={() => selectTab("settings")}
      />
    </>
  );
}

export function useSectionHeaderCompose() {
  const sidebarTabs = useSidebarWorkspaceTabs();
  const floatingTabs = useFloatingWorkspaceTabs();
  const compose = useWorkspaceCompose();
  const activeNewTask = useActiveNewTask();
  return compose !== null && sidebarTabs !== "picker" && !floatingTabs && activeNewTask === null
    ? compose
    : null;
}

export function WorkspaceSectionToolbar({
  showCompose = true,
}: {
  readonly showCompose?: boolean;
}) {
  const sidebarTabs = useSidebarWorkspaceTabs();
  const compose = useSectionHeaderCompose();
  return (
    <>
      {showCompose && compose !== null ? (
        <Toolbar placement="right">
          <Toolbar.Button
            identifier="workspace-compose"
            accessibilityLabel={compose.label}
            icon="square.and.pencil"
            onPress={compose.onPress}
            separateBackground
          />
        </Toolbar>
      ) : null}
      {sidebarTabs === "toolbar" ? (
        <Toolbar placement="bottom">
          <WorkspaceTabToolbarButtons />
        </Toolbar>
      ) : null}
    </>
  );
}
