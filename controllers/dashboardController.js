import {
  createScheduledMeeting,
  getMeeting,
  getMeetingById,
  getMeetingWithCreator,
} from "../services/meetingService.js";
import {
  deleteMeetingSessionWithData,
  getMeetingSessionWithContext,
  listMeetingSessionsForMeeting,
  listMeetingSessionsWithContext,
  renameMeetingSession,
} from "../services/meetingSessionService.js";
import { createSoapNote, getSoapNote, getSoapNotesByMeeting, getSoapNotesBySession, replaceSoapNoteForTemplate, updateSoapNoteLabel, updateSoapNoteSection } from "../services/soapNoteService.js";
import { generateClinicalNote, translateNoteContent } from "../services/soapsService.js";
import { listNoteTemplates, resolveTemplateId } from "../utils/noteTemplates.js";
import { listSupportedLanguages, resolveLanguage, resolveNoteLanguage } from "../utils/languages.js";
import { getDominantTranscriptLanguage } from "../services/transcriptService.js";
import { indexInBackground, indexPrivateNote, indexSoapNote } from "../services/knowledgeIndexService.js";
import { createPrivateNote, getPrivateNotesByMeeting, getPrivateNotesBySession, updatePrivateNote } from "../services/privateNoteService.js";
import { getAssistantNote } from "../services/assistantNoteService.js";
import { getTranscriptsByRoom } from "../services/transcriptService.js";
import { FREE_SOAP_TRANSCRIPT_LIMIT, getUserEntitlements, isFreeSessionLimitExceeded } from "../services/entitlementService.js";
import { isUserIdActive } from "../services/userService.js";
import { sendEnterpriseEnquiryEmail, sendPatientMeetingInviteEmail } from "../utils/mailer.js";
import { buildInviteMessage, isSmsConfigured, normalizePhoneNumber, sendSms } from "../utils/sms.js";
import { sendErrorResponse } from "../utils/errors.js";
import { canAccessMeeting, serializePublicMeeting } from "../utils/authorization.js";

function computeStatus(session, meeting) {
  const now = new Date();
  if (session?.endedAt) return "ended";
  if (session?.startedAt) return "live";
  const scheduled = meeting?.scheduledFor ? new Date(meeting.scheduledFor) : null;
  if (scheduled && scheduled > now) return "scheduled";
  return "ready";
}

function buildClientBase(req) {
  const envBase = process.env.CLIENT_APP_URL?.replace(/\/$/, "");
  if (envBase) return envBase;
  if (req.headers?.origin) return req.headers.origin.replace(/\/$/, "");
  return `${req.protocol}://${req.get("host")}`;
}

// Auto-generated titles become "Visit N" by session index; a title the provider
// actually typed is left alone.
const AUTO_TITLE_PATTERN = /^(session|visit|meeting)\s*\d*$/i;

function normalizeSessionTitle(record, meeting) {
  const sessionTitle = typeof record?.title === "string" ? record.title.trim() : "";
  const meetingTitle = typeof meeting?.title === "string" ? meeting.title.trim() : "";
  const index = Number(record?.visitNumber ?? record?.sessionIndex);
  // A scheduled meeting with no visits yet keeps the title the provider gave it.
  if (!Number.isFinite(index) || index <= 0) return sessionTitle || meetingTitle || "Meeting";
  const fallback = `Visit ${index}`;

  if (!sessionTitle) return fallback;
  if (AUTO_TITLE_PATTERN.test(sessionTitle)) return fallback;
  if (sessionTitle.toLowerCase() === "untitled meeting") return fallback;
  // Older sessions copied the meeting title verbatim; treat that as auto too.
  if (meetingTitle && sessionTitle === meetingTitle) return fallback;
  return sessionTitle;
}

function serializeSessionRecord(record, req) {
  if (!record) return null;
  const meeting = record.meeting || record;
  if (!meeting) return null;
  const status = computeStatus(record.sessionIndex !== undefined ? record : null, meeting);
  const clientBase = buildClientBase(req);
  const joinLink = `${clientBase}/room/${meeting.roomId}`;

  const index = Number(record?.visitNumber ?? record?.sessionIndex);
  return {
    ...meeting,
    title: normalizeSessionTitle(record, meeting),
    // The AI title heads the list; the visit number stays as a second label.
    autoTitle: typeof record?.autoTitle === "string" ? record.autoTitle : "",
    visitLabel: Number.isFinite(index) && index > 0 ? `Visit ${index}` : "",
    _id: record._id || meeting._id,
    meetingId: meeting._id,
    creatorPeerId: record.creatorPeerId || meeting.creatorPeerId,
    creatorSocketId: record.creatorSocketId || meeting.creatorSocketId,
    sessionIndex: record.sessionIndex,
    sessionStartedAt: record.startedAt || null,
    sessionEndedAt: record.endedAt || null,
    createdAt: record.startedAt || record.createdAt || meeting.createdAt,
    creator: record.creator || meeting.creator || null,
    status,
    joinLink,
  };
}

async function getPlanLimitInfoForSession(session) {
  const creatorId = session?.meeting?.createdBy ? String(session.meeting.createdBy) : "";
  if (!creatorId) {
    return { planLimitExceeded: false, planLimitMessage: "" };
  }
  const entitlements = await getUserEntitlements(creatorId);
  const planLimitExceeded = isFreeSessionLimitExceeded(entitlements, session?.sessionIndex);
  return {
    planLimitExceeded,
    planLimitMessage: planLimitExceeded
      ? `Maximum SOAP notes limit exceeded (${FREE_SOAP_TRANSCRIPT_LIMIT}). Upgrade to premium plan for more.`
      : "",
  };
}

async function resolveSessionByParam(id) {
  const session = await getMeetingSessionWithContext(id);
  if (session) return session;

  const meeting = await getMeetingWithCreator(id);
  if (!meeting) return null;
  const sessions = await listMeetingSessionsForMeeting(meeting._id);
  if (!sessions.length) {
    return {
      _id: meeting._id,
      meetingId: meeting._id,
      roomId: meeting.roomId,
      sessionIndex: meeting.currentSessionIndex,
      startedAt: meeting.startedAt,
      endedAt: meeting.endedAt,
      createdAt: meeting.createdAt,
      meeting,
      creator: meeting.creator || null,
      fallbackMeeting: true,
    };
  }

  const latest = sessions[0];
  return {
    ...latest,
    meeting,
    creator: meeting.creator || null,
  };
}

export async function createDashboardMeeting(req, res) {
  try {
    const { title, description, scheduledFor } = req.body || {};
    const meeting = await createScheduledMeeting({
      title,
      description,
      scheduledFor,
      createdBy: req.user?._id,
    });
    res.json({ meeting: serializeSessionRecord({ ...meeting, meeting }, req) });
  } catch (err) {
    res.status(400).json({ error: "Failed to create meeting" });
  }
}

export async function invitePatientToMeeting(req, res) {
  try {
    const meeting = await getMeeting(req.params.roomId);
    if (!meeting) {
      res.status(404).json({ error: "Meeting not found" });
      return;
    }
    if (!canAccessMeeting(meeting, req.user)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const email = String(req.body?.email || "").trim().toLowerCase();
    const patientName = String(req.body?.patientName || "").trim();
    const channel = req.body?.channel === "sms" ? "sms" : "email";
    const phone = normalizePhoneNumber(req.body?.phone);

    if (channel === "sms") {
      if (!isSmsConfigured()) {
        res.status(503).json({ error: "Text invitations are not configured on this server" });
        return;
      }
      const entitlements = await getUserEntitlements(req.user?._id);
      if (!entitlements?.paid) {
        res.status(402).json({ error: "Text invitations are a premium feature", code: "sms_requires_premium" });
        return;
      }
      if (!phone) {
        res.status(400).json({ error: "Enter a valid phone number in international format, for example +14155550123" });
        return;
      }
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: "Enter a valid patient email address" });
      return;
    }

    const providerName =
      String(req.user?.displayName || "").trim() ||
      [req.user?.firstName, req.user?.lastName].filter(Boolean).join(" ").trim() ||
      req.user?.email ||
      "Your healthcare provider";
    const joinLink = `${buildClientBase(req)}/room/${meeting.roomId}`;

    if (channel === "sms") {
      await sendSms({ to: phone, body: buildInviteMessage({ joinLink }) });
    } else {
      await sendPatientMeetingInviteEmail({
        email,
        patientName,
        providerName,
        meetingTitle: meeting.title,
        scheduledFor: meeting.scheduledFor,
        roomId: meeting.roomId,
        joinLink,
      });
    }

    res.json({ message: `Invitation sent to ${channel === "sms" ? phone : email}` });
  } catch (err) {
    sendErrorResponse(res, err, { fallback: "Failed to send invitation", status: 502, event: "meeting.invitation_email_failed" });
  }
}

export async function listDashboardMeetings(req, res) {
  try {
    const sessions = await listMeetingSessionsWithContext(req.user?._id);
    const enriched = sessions.map((item) => serializeSessionRecord(item, req));
    const active = enriched.filter((m) => m?.status !== "ended");
    const past = enriched.filter((m) => m?.status === "ended");
    res.json({ active, past });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch meetings" });
  }
}

export async function getDashboardMeeting(req, res) {
  try {
    const session = await resolveSessionByParam(req.params.id);
    if (!session) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!canAccessMeeting(session.meeting, req.user)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    const notes = session.fallbackMeeting
      ? await getSoapNotesByMeeting(session.meeting._id)
      : await getSoapNotesBySession(session._id);
    res.json({ meeting: serializeSessionRecord(session, req), notes });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch meeting" });
  }
}

export async function listNotesMeetings(req, res) {
  try {
    const sessions = await listMeetingSessionsWithContext(req.user?._id);
    res.json({ meetings: sessions.map((s) => serializeSessionRecord(s, req)) });
  } catch {
    res.status(500).json({ error: "Failed to fetch meetings" });
  }
}

export async function getNotesMeeting(req, res) {
  try {
    const session = await resolveSessionByParam(req.params.id);
    if (!session) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!canAccessMeeting(session.meeting, req.user)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const planLimit = await getPlanLimitInfoForSession(session);

    const transcripts = session.fallbackMeeting
      ? await getTranscriptsByRoom(session.meeting.roomId)
      : await getTranscriptsByRoom(session.meeting.roomId, {
          meetingSessionId: session._id,
          sessionIndex: session.sessionIndex,
        });

    const notes = session.fallbackMeeting
      ? await getSoapNotesByMeeting(session.meeting._id)
      : await getSoapNotesBySession(session._id);
    const privateNotes = session.fallbackMeeting
      ? await getPrivateNotesByMeeting(session.meeting._id, { createdBy: req.user?._id })
      : await getPrivateNotesBySession(session._id, { createdBy: req.user?._id });

    const limitedTranscripts = planLimit.planLimitExceeded ? [] : transcripts;
    const limitedNotes = planLimit.planLimitExceeded ? [] : notes;
    const soapProcessing =
      !planLimit.planLimitExceeded &&
      !limitedNotes.length &&
      limitedTranscripts.length > 0 &&
      Boolean(session.endedAt || session?.meeting?.endedAt);

    const assistantNote = await getAssistantNote({
      meetingSessionId: session.fallbackMeeting ? undefined : session._id,
      meetingId: session.meeting._id,
    });

    res.json({
      meeting: serializeSessionRecord(session, req),
      assistantNote,
      transcripts: limitedTranscripts,
      notes: limitedNotes,
      privateNotes,
      soapProcessing,
      planLimitExceeded: planLimit.planLimitExceeded,
      planLimitMessage: planLimit.planLimitMessage,
    });
  } catch {
    res.status(500).json({ error: "Failed to fetch meeting data" });
  }
}

export async function updatePrivateMeetingNote(req, res) {
  try {
    const content = String(req.body?.content || "").trim();
    if (!content) {
      res.status(400).json({ error: "Private note content is required" });
      return;
    }
    // Scoped to the author, so one provider cannot edit another's private note.
    const note = await updatePrivateNote(req.params.noteId, req.user?._id, content);
    if (!note) {
      res.status(404).json({ error: "Private note not found" });
      return;
    }
    indexInBackground(() => indexPrivateNote(note._id), "private_note");
    res.json({ note });
  } catch (err) {
    sendErrorResponse(res, err, { fallback: "Failed to update private note", status: 400, event: "meeting.private_note_update_failed" });
  }
}

export async function createPrivateMeetingNote(req, res) {
  try {
    const content = String(req.body?.content || "").trim();
    if (!content) {
      res.status(400).json({ error: "Private note content is required" });
      return;
    }

    const session = await getMeetingSessionWithContext(req.params.id);
    if (session) {
      if (!canAccessMeeting(session.meeting, req.user)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      const note = await createPrivateNote({
        meetingId: session.meeting._id,
        meetingSessionId: session._id,
        sessionIndex: session.sessionIndex,
        roomId: session.meeting.roomId,
        content,
        createdBy: req.user?._id,
      });
      indexInBackground(() => indexPrivateNote(note._id), "private_note");
      res.json({ note });
      return;
    }

    const meeting = await getMeetingById(req.params.id);
    if (!meeting) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!canAccessMeeting(meeting, req.user)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    const note = await createPrivateNote({
      meetingId: meeting._id,
      roomId: meeting.roomId,
      content,
      createdBy: req.user?._id,
    });
    indexInBackground(() => indexPrivateNote(note._id), "private_note");
    res.json({ note });
  } catch {
    res.status(400).json({ error: "Failed to save private note" });
  }
}

export async function getPrivateMeetingNotes(req, res) {
  try {
    const session = await getMeetingSessionWithContext(req.params.id);
    if (session) {
      if (!canAccessMeeting(session.meeting, req.user)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      const notes = await getPrivateNotesBySession(session._id, { createdBy: req.user?._id });
      res.json({ notes });
      return;
    }

    const meeting = await getMeetingById(req.params.id);
    if (!meeting) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!canAccessMeeting(meeting, req.user)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    const notes = await getPrivateNotesByMeeting(meeting._id, { createdBy: req.user?._id });
    res.json({ notes });
  } catch {
    res.status(500).json({ error: "Failed to fetch private notes" });
  }
}

export async function renameNotesMeeting(req, res) {
  try {
    const session = await getMeetingSessionWithContext(req.params.id);
    if (!session) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!canAccessMeeting(session.meeting, req.user)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    const title = String(req.body?.title || "").trim();
    if (!title) {
      res.status(400).json({ error: "Session title is required" });
      return;
    }
    const updated = await renameMeetingSession(session._id, title);
    if (!updated) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const refreshed = await getMeetingSessionWithContext(session._id);
    res.json({ meeting: serializeSessionRecord(refreshed, req) });
  } catch {
    res.status(400).json({ error: "Failed to rename meeting session" });
  }
}

export async function deleteNotesMeeting(req, res) {
  try {
    const session = await getMeetingSessionWithContext(req.params.id);
    if (!session) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!canAccessMeeting(session.meeting, req.user)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    await deleteMeetingSessionWithData(session._id, {
      actorId: req.user?._id,
      reason: "Deleted by provider",
    });
    res.json({ status: "ok" });
  } catch {
    res.status(400).json({ error: "Failed to delete meeting session" });
  }
}

export async function createMeetingNote(req, res) {
  try {
    const session = await getMeetingSessionWithContext(req.params.id);
    if (session) {
      if (!canAccessMeeting(session.meeting, req.user)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      const { content, summary } = req.body || {};
      const note = await createSoapNote({
        meetingId: session.meeting._id,
        meetingSessionId: session._id,
        sessionIndex: session.sessionIndex,
        roomId: session.meeting.roomId,
        content,
        summary,
        createdBy: req.user?._id,
      });
      indexInBackground(() => indexSoapNote(note?._id), "soap");
      res.json({ note });
      return;
    }

    const meeting = await getMeetingById(req.params.id);
    if (!meeting) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!canAccessMeeting(meeting, req.user)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    const { content, summary } = req.body || {};
    const note = await createSoapNote({
      meetingId: meeting._id,
      roomId: meeting.roomId,
      content,
      summary,
      createdBy: req.user?._id,
    });
    indexInBackground(() => indexSoapNote(note?._id), "soap");
    res.json({ note });
  } catch (err) {
    res.status(400).json({ error: "Failed to save note" });
  }
}

export async function getInviteChannels(req, res) {
  try {
    const entitlements = await getUserEntitlements(req.user?._id);
    res.json({
      email: true,
      sms: isSmsConfigured(),
      smsRequiresUpgrade: isSmsConfigured() && !entitlements?.paid,
    });
  } catch (err) {
    sendErrorResponse(res, err, { fallback: "Failed to load invite options", status: 500, event: "meeting.invite_options_failed" });
  }
}

// Returns a translated copy for reading; nothing stored changes.
export async function translateMeetingNote(req, res) {
  try {
    const session = await resolveSessionByParam(req.params.id);
    if (!session) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!canAccessMeeting(session.meeting, req.user)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    const language = resolveLanguage(req.body?.language);
    if (!language || language === "auto") {
      res.status(400).json({ error: "Choose a language to translate into" });
      return;
    }
    const note = await getSoapNote(req.params.noteId);
    if (!note) {
      res.status(404).json({ error: "Note not found" });
      return;
    }
    const content = await translateNoteContent(note.content, { to: language });
    if (!content) {
      res.status(502).json({ error: "Could not translate that note, try again" });
      return;
    }
    res.json({ content, language });
  } catch (err) {
    sendErrorResponse(res, err, { fallback: "Failed to translate note", status: 500, event: "meeting.note_translate_failed" });
  }
}

const ENQUIRY_FIELDS = [
  "firstName", "lastName", "workEmail", "phone", "jobTitle", "organisation", "website",
  "orgType", "professionals", "locations", "useCase", "expectedUsers",
  "timeline", "budget", "requirements", "contactPreference",
];

// Public: a sales form, so no PHI and no session.
export async function submitEnterpriseEnquiry(req, res) {
  try {
    const body = req.body || {};
    const email = String(body.workEmail || "").trim();
    if (!String(body.firstName || "").trim() || !String(body.organisation || "").trim()) {
      res.status(400).json({ error: "Name and organisation are required" });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: "Enter a valid work email address" });
      return;
    }
    const fields = Object.fromEntries(
      ENQUIRY_FIELDS.map((key) => [key, String(body[key] || "").trim().slice(0, 1000)]).filter(([, v]) => v)
    );
    await sendEnterpriseEnquiryEmail(fields);
    res.json({ status: "ok" });
  } catch (err) {
    sendErrorResponse(res, err, { fallback: "Could not send your enquiry", status: 500, event: "enterprise.enquiry_failed" });
  }
}

export function fetchNoteTemplates(_req, res) {
  res.json({ templates: listNoteTemplates() });
}

// Generates one of the alternative note formats on demand, from the visit's
// existing transcript. The default SOAP note is produced when the call ends.
export async function generateMeetingNote(req, res) {
  try {
    const session = await resolveSessionByParam(req.params.id);
    if (!session) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!canAccessMeeting(session.meeting, req.user)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const template = resolveTemplateId(req.body?.template);
    const planLimit = await getPlanLimitInfoForSession(session);
    if (planLimit.planLimitExceeded) {
      res.status(402).json({ error: planLimit.planLimitMessage });
      return;
    }

    const transcripts = session.fallbackMeeting
      ? await getTranscriptsByRoom(session.meeting.roomId)
      : await getTranscriptsByRoom(session.meeting.roomId, {
          meetingSessionId: session._id,
          sessionIndex: session.sessionIndex,
        });
    const text = transcripts.map((item) => item.text).filter(Boolean).join("\n");
    if (!text.trim()) {
      res.status(422).json({ error: "This visit has no transcript to work from" });
      return;
    }

    const detected = await getDominantTranscriptLanguage(
      session.meeting.roomId,
      session.fallbackMeeting ? undefined : session.sessionIndex
    );
    const language = resolveNoteLanguage({ selected: session.meeting.transcriptLanguage, detected });
    const content = await generateClinicalNote(text, { language, template });
    if (!content || !Object.keys(content).length) {
      res.status(502).json({ error: "Could not generate that note, try again" });
      return;
    }

    const note = await replaceSoapNoteForTemplate({
      roomId: session.meeting.roomId,
      content,
      meetingId: session.meeting._id,
      meetingSessionId: session.fallbackMeeting ? undefined : session._id,
      sessionIndex: session.sessionIndex,
      createdBy: req.user?._id,
      language,
      template,
    });
    indexInBackground(() => indexSoapNote(note?._id), "soap");
    res.json({ note });
  } catch (err) {
    sendErrorResponse(res, err, { fallback: "Failed to generate note", status: 500, event: "meeting.note_generate_failed" });
  }
}

export async function getMeetingNotes(req, res) {
  try {
    const session = await getMeetingSessionWithContext(req.params.id);
    if (session) {
      if (!canAccessMeeting(session.meeting, req.user)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      const notes = await getSoapNotesBySession(session._id);
      res.json({ notes });
      return;
    }

    const meeting = await getMeetingById(req.params.id);
    if (!meeting) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!canAccessMeeting(meeting, req.user)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    const notes = await getSoapNotesByMeeting(meeting._id);
    res.json({ notes });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch notes" });
  }
}

export async function updateMeetingNote(req, res) {
  try {
    const section = String(req.body?.section || "").trim().toLowerCase();
    const content = String(req.body?.content ?? "");
    const editingLabel = typeof req.body?.label === "string";
    // The template decides which sections exist; the service checks against it.
    if (!/^[a-z_]{1,40}$/.test(section)) {
      res.status(400).json({ error: "Valid note section is required" });
      return;
    }
    const applyEdit = (noteId) =>
      editingLabel ? updateSoapNoteLabel(noteId, section, req.body.label) : updateSoapNoteSection(noteId, section, content);

    const session = await getMeetingSessionWithContext(req.params.id);
    if (session) {
      if (!canAccessMeeting(session.meeting, req.user)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      const existing = await getSoapNote(req.params.noteId);
      if (!existing || String(existing.meetingSessionId || "") !== String(session._id)) {
        res.status(404).json({ error: "Note not found" });
        return;
      }
      const note = await applyEdit(req.params.noteId);
      if (!note) {
        res.status(400).json({ error: "That section is not part of this note" });
        return;
      }
      if (!editingLabel) indexInBackground(() => indexSoapNote(req.params.noteId), "soap");
      res.json({ note });
      return;
    }

    const meeting = await getMeetingById(req.params.id);
    if (!meeting) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!canAccessMeeting(meeting, req.user)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const existing = await getSoapNote(req.params.noteId);
    if (!existing || String(existing.meetingId || "") !== String(meeting._id)) {
      res.status(404).json({ error: "Note not found" });
      return;
    }
    const note = await applyEdit(req.params.noteId);
    if (!note) {
      res.status(400).json({ error: "That section is not part of this note" });
      return;
    }
    if (!editingLabel) indexInBackground(() => indexSoapNote(req.params.noteId), "soap");
    res.json({ note });
  } catch {
    res.status(400).json({ error: "Failed to update note" });
  }
}

export async function getPublicMeeting(req, res) {
  try {
    const meeting = await getMeeting(req.params.roomId);
    if (!meeting) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (meeting.createdBy && !(await isUserIdActive(meeting.createdBy))) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json({ meeting: serializePublicMeeting(meeting) });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch meeting" });
  }
}
