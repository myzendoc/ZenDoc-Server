import mongoose from "mongoose";
import { softDeletePlugin } from "./plugins/softDelete.js";

// A provider's previous questions and answers. Both are PHI, so both are
// field-encrypted, and the row is scoped to the provider who asked.
const askHistorySchema = new mongoose.Schema(
  {
    ownerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    scope: { type: String, enum: ["all_records", "meeting"], default: "all_records" },
    meetingSessionId: { type: mongoose.Schema.Types.ObjectId, ref: "MeetingSession", index: true },
    meetingId: { type: mongoose.Schema.Types.ObjectId, ref: "Meeting", index: true },
    question: { type: String, required: true },
    answer: { type: String, required: true },
  },
  { timestamps: true }
);

askHistorySchema.index({ ownerId: 1, createdAt: -1 });

askHistorySchema.plugin(softDeletePlugin);

export const AskHistory = mongoose.model("AskHistory", askHistorySchema);
