import { describeCheckoutDiscard } from "@t3tools/client-runtime/git-explorer";

import * as Dialog from "../../components/ui/Dialog";

/** Asks whether to discard the files Git said block a switch or pull; resolves false on cancel. */
export function confirmLocalChangesDiscard(
  branch: string,
  paths: readonly string[],
  action: "switch" | "pull",
) {
  const { title, description, pathList, confirmLabel } = describeCheckoutDiscard(
    branch,
    paths,
    action,
  );
  return new Promise<boolean>((resolve) =>
    Dialog.confirm({
      title,
      message: `${description}\n\n${pathList}`,
      confirmText: confirmLabel,
      destructive: true,
      onConfirm: () => resolve(true),
      onCancel: () => resolve(false),
    }),
  );
}
