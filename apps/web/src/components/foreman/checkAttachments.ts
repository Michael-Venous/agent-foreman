import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  ThreadId,
  type ChatImageAttachment,
  type EnvironmentId,
} from "@t3tools/contracts";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { attachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import { runAttachmentUploadCycle } from "@t3tools/client-runtime/state/attachments";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";

import { newMessageId } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { attachmentEnvironment } from "~/state/attachments";
import { readPreparedConnection } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "~/types";

export interface PendingCheckImage {
  readonly id: string;
  readonly file: File;
  readonly previewUrl: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export function extractImageFiles(files: FileList | readonly File[] | null | undefined): File[] {
  if (!files) return [];
  const list = Array.from(files);
  return list.filter((file) => {
    const mime = file.type.toLowerCase();
    return (
      mime.startsWith("image/") && file.size > 0 && file.size <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
    );
  });
}

export function extractClipboardImages(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const fromItems: File[] = [];
  if (data.items) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file" || !item.type.toLowerCase().startsWith("image/")) continue;
      const file = item.getAsFile();
      if (file) fromItems.push(file);
    }
  }
  if (fromItems.length > 0) return extractImageFiles(fromItems);
  return extractImageFiles(data.files);
}

async function postImageBytes(
  url: string,
  mimeType: string,
  file: File,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": mimeType },
    body: file,
    signal,
  });
  if (!response.ok) throw new Error(`Upload rejected (${response.status})`);
}

/** Uploads one image via the existing `/api/attachments/upload` signed upload flow. */
export async function uploadCheckImage(
  environmentId: EnvironmentId,
  file: File,
): Promise<ChatImageAttachment> {
  const mimeType =
    PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find((m) => m === file.type.toLowerCase()) ??
    "image/png";
  const name = file.name || `feedback-${Date.now()}.png`;
  const result = await Effect.runPromise(
    runAttachmentUploadCycle({
      registry: appAtomRegistry,
      createUploadUrl: attachmentEnvironment.createUploadUrl,
      remove: attachmentEnvironment.remove,
      environmentId,
      upload: { name, mimeType, sizeBytes: file.size },
      resolveUploadUrl: (relativeUrl) => {
        const connection = readPreparedConnection(environmentId);
        return connection ? resolveAssetUrl(connection.httpBaseUrl, relativeUrl) : null;
      },
      transport: (url) =>
        Effect.tryPromise({
          try: (signal) => postImageBytes(url, mimeType, file, signal),
          catch: attachmentUploadError,
        }),
    }),
  );
  if (result.status !== "uploaded") {
    throw new Error(
      result.error instanceof Error ? result.error.message : "Could not upload image.",
    );
  }
  return {
    type: "image",
    id: ChatAttachmentId.make(result.attachmentId),
    name,
    mimeType,
    sizeBytes: file.size,
  };
}

/**
 * Fallback when the live server hasn't restarted yet to accept `attachments` on `/api/foreman/goals`:
 * forwards the already-uploaded attachments directly to the task's session thread via `startTurn`.
 */
export async function forwardAttachmentsToThread(
  environmentId: EnvironmentId,
  threadId: string,
  attachments: readonly ChatImageAttachment[],
): Promise<void> {
  if (attachments.length === 0) return;
  await runAtomCommand(appAtomRegistry, threadEnvironment.startTurn, {
    environmentId,
    input: {
      threadId: ThreadId.make(threadId),
      message: {
        messageId: newMessageId(),
        role: "user",
        text: "Attached reference image(s) for my feedback on the board.",
        attachments: [...attachments],
      },
      runtimeMode: DEFAULT_RUNTIME_MODE,
      interactionMode: DEFAULT_INTERACTION_MODE,
      dispatchMode: "queue",
    },
  });
}
