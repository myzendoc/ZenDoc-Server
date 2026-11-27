import { AssistantNote } from "../models/assistantNote.js";
import { decryptFieldOrNull, encryptField } from "../utils/fieldCipher.js";
import { logError } from "../utils/logging.js";

export const ASSIST_FOLLOWUPS_CONTEXT = "AssistantNote.followUps";
export const ASSIST_DIAGNOSTICS_CONTEXT = "AssistantNote.diagnostics";

function parse(value, context) {
  const raw = decryptFieldOrNull(value, context);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// One row per session, replaced as the assistant revises itself.
export async function saveAssistantNote({ meetingId, meetingSessionId, roomId, createdBy, followUps, diagnostics }) {
  if (!meetingSessionId && !meetingId) return null;
  const filter = meetingSessionId ? { meetingSessionId } : { meetingId };
  try {
    return await AssistantNote.findOneAndUpdate(
      filter,
      {
        $set: {
          meetingId,
          meetingSessionId,
          roomId,
          createdBy,
          followUps: encryptField(JSON.stringify(followUps || []), ASSIST_FOLLOWUPS_CONTEXT),
          diagnostics: encryptField(JSON.stringify(diagnostics || []), ASSIST_DIAGNOSTICS_CONTEXT),
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } catch (err) {
    logError("assistant.note_save_failed", err);
    return null;
  }
}

export async function getAssistantNote({ meetingSessionId, meetingId }) {
  const filter = meetingSessionId ? { meetingSessionId } : meetingId ? { meetingId } : null;
  if (!filter) return null;
  const row = await AssistantNote.findOne(filter).lean();
  if (!row) return null;
  return {
    followUps: parse(row.followUps, ASSIST_FOLLOWUPS_CONTEXT),
    diagnostics: parse(row.diagnostics, ASSIST_DIAGNOSTICS_CONTEXT),
    updatedAt: row.updatedAt,
  };
}
