import { Type } from "@google/genai";
import { SoapNote } from "../models/soapNote.js";
import { Meeting } from "../models/meeting.js";
import { MeetingSession } from "../models/meetingSession.js";
import { getAgentPlatformClient, getSoapAuthMode } from "./soapsService.js";
import { decryptValues, decryptFieldOrNull } from "../utils/fieldCipher.js";
import { SOAP_CONTENT_CONTEXT } from "./soapNoteService.js";
import { SESSION_AUTO_TITLE_CONTEXT, SESSION_TITLE_CONTEXT } from "./meetingSessionService.js";
import { logError } from "../utils/logging.js";

const MODEL = "gemini-2.5-flash";
const MAX_VISITS = 40;
const MAX_CHARS = 24000;

const schema = {
  type: Type.OBJECT,
  properties: {
    tasks: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          task: { type: Type.STRING, description: "The action, phrased as an instruction to the provider" },
          category: {
            type: Type.STRING,
            description: "One of: follow-up, referral, investigation, medication, counselling, admin",
          },
          urgency: { type: Type.STRING, description: "One of: soon, routine" },
          due: { type: Type.STRING, description: "When it is due, as stated in the note, else empty" },
          visitId: { type: Type.STRING, description: "The visit id this came from" },
        },
        required: ["task", "category", "urgency", "visitId"],
      },
    },
  },
  required: ["tasks"],
};

const INSTRUCTION = `You read a provider's clinical notes and list the actions they still have to carry out.

Rules:
- Only list actions the provider must do: order a test, chase a result, make a referral, review a medication, book or conduct a follow-up, send a letter or summary.
- Do not list things the patient must do, and do not list anything already completed.
- Use the visit id given with each note in the visitId field, exactly as supplied.
- Phrase each task as a short instruction starting with a verb. No more than about twelve words.
- Set urgency to "soon" only where the note states a short timeframe, a red flag, or an abnormal result needing action. Everything else is "routine".
- Set due to the interval or date the note states, such as "4 weeks" or "2026-12-01". Leave it empty if the note gives none.
- Return an empty list rather than inventing work. Never fabricate a task.
- Call the person the patient, never a client.
- Use clinical terminology.`;

export function isTaskBoardConfigured() {
  return getSoapAuthMode() !== "unconfigured";
}

function flatten(content) {
  return Object.values(content || {})
    .map((value) =>
      String(value || "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter(Boolean)
    .join(" ");
}

// Reads the provider's own notes only, newest first.
export async function buildTaskBoard(ownerId) {
  if (!ownerId || !isTaskBoardConfigured()) return { tasks: [], visits: 0 };

  const notes = await SoapNote.find({ createdBy: ownerId }).sort({ createdAt: -1 }).limit(MAX_VISITS).lean();
  if (!notes.length) return { tasks: [], visits: 0 };

  const sessionIds = notes.map((note) => note.meetingSessionId).filter(Boolean);
  const [sessions, meetings] = await Promise.all([
    sessionIds.length
      ? MeetingSession.find({ _id: { $in: sessionIds } }, { title: 1, autoTitle: 1, visitNumber: 1, startedAt: 1 }).lean()
      : [],
    Meeting.find({ _id: { $in: notes.map((note) => note.meetingId).filter(Boolean) } }, { startedAt: 1 }).lean(),
  ]);
  const sessionById = new Map(sessions.map((row) => [String(row._id), row]));
  const meetingById = new Map(meetings.map((row) => [String(row._id), row]));

  const visits = [];
  let budget = MAX_CHARS;
  for (const note of notes) {
    const body = flatten(decryptValues(note.content || {}, SOAP_CONTENT_CONTEXT));
    if (!body) continue;
    const session = sessionById.get(String(note.meetingSessionId));
    const title =
      decryptFieldOrNull(session?.autoTitle, SESSION_AUTO_TITLE_CONTEXT) ||
      decryptFieldOrNull(session?.title, SESSION_TITLE_CONTEXT) ||
      "Visit";
    const id = String(note.meetingSessionId || note.meetingId || note._id);
    const slice = body.slice(0, 2200);
    if (budget - slice.length < 0) break;
    budget -= slice.length;
    visits.push({
      id,
      title,
      visitLabel: session?.visitNumber ? `Visit ${session.visitNumber}` : "",
      occurredAt: session?.startedAt || meetingById.get(String(note.meetingId))?.startedAt || note.createdAt,
      body: slice,
    });
  }
  if (!visits.length) return { tasks: [], visits: 0 };

  const prompt = visits
    .map((visit) => `Visit id: ${visit.id}\nVisit: ${visit.title}\nNote: ${visit.body}`)
    .join("\n\n---\n\n");

  try {
    const response = await getAgentPlatformClient().models.generateContent({
      model: MODEL,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: {
        systemInstruction: INSTRUCTION,
        responseMimeType: "application/json",
        responseSchema: schema,
        temperature: 0.1,
        thinkingConfig: { thinkingBudget: 0 },
      },
    });
    const parsed = JSON.parse(response?.text?.trim() || "{}");
    const byId = new Map(visits.map((visit) => [visit.id, visit]));

    const tasks = (Array.isArray(parsed?.tasks) ? parsed.tasks : [])
      .filter((task) => String(task?.task || "").trim() && byId.has(String(task.visitId)))
      .map((task) => {
        const visit = byId.get(String(task.visitId));
        return {
          task: String(task.task).trim(),
          category: String(task.category || "admin").toLowerCase(),
          urgency: String(task.urgency || "routine").toLowerCase() === "soon" ? "soon" : "routine",
          due: String(task.due || "").trim(),
          visitId: visit.id,
          visitTitle: visit.title,
          visitLabel: visit.visitLabel,
          occurredAt: visit.occurredAt,
        };
      })
      // Urgent work first, then the most recent visits.
      .sort((a, b) => {
        if (a.urgency !== b.urgency) return a.urgency === "soon" ? -1 : 1;
        return new Date(b.occurredAt || 0) - new Date(a.occurredAt || 0);
      });

    return { tasks, visits: visits.length };
  } catch (err) {
    logError("tasks.build_failed", err);
    return { tasks: [], visits: visits.length, error: true };
  }
}
