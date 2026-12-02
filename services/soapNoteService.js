import { SoapNote } from "../models/soapNote.js";
import { sanitizeClinicalHtml, sanitizeSoapContent, sanitizeSoapNote } from "../utils/clinicalHtml.js";
import { decryptFieldOrNull, decryptValues, encryptField, encryptValues } from "../utils/fieldCipher.js";
import { getTemplateSectionKeys, resolveTemplateId } from "../utils/noteTemplates.js";
import { logError } from "../utils/logging.js";

// Sections encrypted individually so one can be updated alone.
export const SOAP_CONTENT_CONTEXT = "SoapNote.content";
export const SOAP_SUMMARY_CONTEXT = "SoapNote.summary";
export const SOAP_LABEL_CONTEXT = "SoapNote.labels";
const MAX_LABEL_LENGTH = 80;

function decryptNote(note) {
  if (!note) return null;
  const plain = typeof note.toObject === "function" ? note.toObject() : { ...note };
  plain.content = decryptValues(plain.content, SOAP_CONTENT_CONTEXT);
  if (plain.labels) plain.labels = decryptValues(plain.labels, SOAP_LABEL_CONTEXT);
  if (plain.summary) {
    const summary = decryptFieldOrNull(plain.summary, SOAP_SUMMARY_CONTEXT);
    if (summary === null) logError("phi.soap_summary_decrypt_failed", new Error(`SoapNote ${plain._id} summary unreadable`));
    plain.summary = summary ?? "";
  }
  // Sanitise after decrypt so stored ciphertext stays byte-identical.
  return sanitizeSoapNote(plain);
}

export async function createSoapNote({ roomId, content, meetingId, meetingSessionId, sessionIndex, createdBy, summary, language, template }) {
  if (!roomId && !meetingId && !meetingSessionId) return null;
  if (!content) return null;
  const normalizedContent = sanitizeSoapContent(content);
  if (!Object.keys(normalizedContent).length) return null;
  const note = await SoapNote.create({
    roomId,
    content: encryptValues(normalizedContent, SOAP_CONTENT_CONTEXT),
    meetingId,
    meetingSessionId,
    sessionIndex,
    createdBy,
    summary: summary ? encryptField(summary, SOAP_SUMMARY_CONTEXT) : summary,
    language: language || undefined,
    template: resolveTemplateId(template),
  });
  return decryptNote(note);
}

export async function getSoapNotesByRoom(roomId, options = {}) {
  if (!roomId) return [];
  const filter = { roomId };
  if (options.sessionIndex !== undefined && options.sessionIndex !== null) {
    filter.sessionIndex = options.sessionIndex;
  }
  if (options.meetingSessionId) {
    filter.meetingSessionId = options.meetingSessionId;
  }
  const notes = await SoapNote.find(filter).sort({ createdAt: -1 }).lean();
  return notes.map(decryptNote);
}

export async function getSoapNotesByMeeting(meetingId, options = {}) {
  if (!meetingId) return [];
  const filter = { meetingId };
  if (options.sessionIndex !== undefined && options.sessionIndex !== null) {
    filter.sessionIndex = options.sessionIndex;
  }
  if (options.meetingSessionId) {
    filter.meetingSessionId = options.meetingSessionId;
  }
  const notes = await SoapNote.find(filter).sort({ createdAt: -1 }).lean();
  return notes.map(decryptNote);
}

export async function getSoapNotesBySession(meetingSessionId) {
  if (!meetingSessionId) return [];
  const notes = await SoapNote.find({ meetingSessionId }).sort({ createdAt: -1 }).lean();
  return notes.map(decryptNote);
}

export async function replaceSoapNoteForTemplate({ roomId, content, meetingId, meetingSessionId, sessionIndex, createdBy, language, template }) {
  const templateId = resolveTemplateId(template);
  const filter = meetingSessionId ? { meetingSessionId } : { meetingId };
  if (filter.meetingSessionId || filter.meetingId) {
    await SoapNote.softDelete({ ...filter, template: templateId }, { actorId: createdBy, reason: "regenerated" });
  }
  return createSoapNote({
    roomId,
    content,
    meetingId,
    meetingSessionId,
    sessionIndex,
    createdBy,
    language,
    template: templateId,
  });
}

export async function getSoapNote(id) {
  if (!id) return null;
  const note = await SoapNote.findById(id).lean();
  return decryptNote(note);
}

export async function updateSoapNoteLabel(id, section, label) {
  if (!id || !section) return null;
  const note = await SoapNote.findById(id);
  if (!note) return null;
  if (!getTemplateSectionKeys(note.template).includes(section)) return null;
  const text = String(label || "").replace(/\s+/g, " ").trim().slice(0, MAX_LABEL_LENGTH);
  const next = { ...(note.labels || {}) };
  // An empty title falls back to the template's own label.
  if (text) next[section] = encryptField(text, `${SOAP_LABEL_CONTEXT}.${section}`);
  else delete next[section];
  note.labels = Object.keys(next).length ? next : undefined;
  note.markModified("labels");
  await note.save();
  return decryptNote(note);
}

export async function updateSoapNoteSection(id, section, value) {
  if (!id || !section) return null;

  const note = await SoapNote.findById(id);
  if (!note) return null;
  if (!getTemplateSectionKeys(note.template).includes(section)) return null;
  const nextContent = {
    ...(note.content || {}),
    [section]: encryptField(sanitizeClinicalHtml(value), `${SOAP_CONTENT_CONTEXT}.${section}`),
  };
  note.content = nextContent;
  note.markModified("content");
  await note.save();
  return decryptNote(note);
}
