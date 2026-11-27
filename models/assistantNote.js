import mongoose from "mongoose";
import { softDeletePlugin } from "./plugins/softDelete.js";

// What the in-call assistant suggested, kept beside the visit's private notes.
// Both fields are clinical content, so both are field-encrypted.
const assistantNoteSchema = new mongoose.Schema(
  {
    meetingId: { type: mongoose.Schema.Types.ObjectId, ref: "Meeting", index: true },
    meetingSessionId: { type: mongoose.Schema.Types.ObjectId, ref: "MeetingSession", index: true },
    roomId: { type: String, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
    followUps: { type: String },
    diagnostics: { type: String },
  },
  { timestamps: true }
);

assistantNoteSchema.plugin(softDeletePlugin);

export const AssistantNote = mongoose.model("AssistantNote", assistantNoteSchema);
