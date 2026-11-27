import { Meeting } from "../models/meeting.js";
import { MeetingSession } from "../models/meetingSession.js";
import { User } from "../models/user.js";
import { Transcript } from "../models/transcript.js";
import { KnowledgeChunk } from "../models/knowledgeChunk.js";
import { SoapNote } from "../models/soapNote.js";
import { PrivateNote } from "../models/privateNote.js";
import { decryptMeeting } from "./meetingService.js";
import { decryptFieldOrNull, encryptField } from "../utils/fieldCipher.js";

const SAFE_CREATOR_FIELDS = "_id firstName lastName displayName email";

// Titles carry patient names, so treated as PHI.
export const SESSION_TITLE_CONTEXT = "MeetingSession.title";

export const SESSION_AUTO_TITLE_CONTEXT = "MeetingSession.autoTitle";

export function decryptSession(session) {
  if (!session) return session;
  const plain = typeof session.toObject === "function" ? session.toObject() : { ...session };
  if (plain.title) plain.title = decryptFieldOrNull(plain.title, SESSION_TITLE_CONTEXT) ?? "";
  if (plain.autoTitle) plain.autoTitle = decryptFieldOrNull(plain.autoTitle, SESSION_AUTO_TITLE_CONTEXT) ?? "";
  return plain;
}

export async function setSessionAutoTitle(sessionId, autoTitle) {
  const text = String(autoTitle || "").trim().slice(0, 80);
  if (!sessionId || !text) return null;
  return MeetingSession.findByIdAndUpdate(
    sessionId,
    { $set: { autoTitle: encryptField(text, SESSION_AUTO_TITLE_CONTEXT) } },
    { new: true }
  ).lean();
}

export function encryptSessionTitle(title) {
  return title ? encryptField(title, SESSION_TITLE_CONTEXT) : title;
}

// Video calls, voice visits and uploads share one numbering series per
// provider, so a recording does not restart at "Visit 1".
export async function nextVisitNumber(ownerId) {
  if (!ownerId) return 1;
  const latest = await MeetingSession.findOne({ createdBy: ownerId, visitNumber: { $ne: null } })
    .sort({ visitNumber: -1 })
    .select("visitNumber")
    .setOptions({ includeDeleted: true })
    .lean();
  if (latest?.visitNumber) return latest.visitNumber + 1;
  // First numbered visit for a provider who already has unnumbered history.
  const existing = await MeetingSession.countDocuments({ createdBy: ownerId }).setOptions({
    includeDeleted: true,
  });
  return existing + 1;
}

export async function startMeetingSession({ roomId, creatorPeerId, creatorSocketId }) {
  if (!roomId) return null;
  const now = new Date();
  let meeting = await Meeting.findOne({ roomId });
  if (!meeting) {
    meeting = await Meeting.create({ roomId });
  }

  const nextIndex = (meeting.sessionsCount || 0) + 1;
  meeting.sessionsCount = nextIndex;
  meeting.currentSessionIndex = nextIndex;
  meeting.startedAt = now;
  meeting.endedAt = null;
  if (creatorPeerId !== undefined) meeting.creatorPeerId = creatorPeerId;
  if (creatorSocketId !== undefined) meeting.creatorSocketId = creatorSocketId;
  await meeting.save();

  const visitNumber = await nextVisitNumber(meeting.createdBy);
  const session = await MeetingSession.create({
    meetingId: meeting._id,
    roomId,
    title: encryptSessionTitle(`Visit ${visitNumber}`),
    sessionIndex: nextIndex,
    visitNumber,
    startedAt: now,
    creatorPeerId: creatorPeerId || meeting.creatorPeerId,
    creatorSocketId: creatorSocketId || meeting.creatorSocketId,
    createdBy: meeting.createdBy,
  });

  return {
    meeting: decryptMeeting(meeting),
    session: decryptSession(session),
  };
}

export async function endMeetingSession({ roomId, meetingSessionId, sessionIndex, endedAt }) {
  const endAt = endedAt || new Date();
  let session = null;
  if (meetingSessionId) {
    session = await MeetingSession.findById(meetingSessionId);
  }
  if (!session && roomId && sessionIndex) {
    session = await MeetingSession.findOne({ roomId, sessionIndex });
  }
  if (!session && roomId) {
    session = await MeetingSession.findOne({ roomId }).sort({ sessionIndex: -1 });
  }
  if (!session) return null;

  if (!session.endedAt) {
    session.endedAt = endAt;
    await session.save();
  }

  await Meeting.findByIdAndUpdate(session.meetingId, {
    $set: { endedAt: session.endedAt, currentSessionIndex: null },
  });

  return decryptSession(session);
}

export async function listMeetingSessionsWithContext(userId, includeAll = false) {
  const meetingFilter = includeAll ? {} : { createdBy: userId };
  const meetings = await Meeting.find(meetingFilter).lean();
  if (!meetings.length) return [];

  const meetingById = new Map(meetings.map((m) => [String(m._id), m]));
  const meetingIds = meetings.map((m) => m._id);
  const sessions = await MeetingSession.find({ meetingId: { $in: meetingIds } }).sort({ startedAt: -1, createdAt: -1 }).lean();

  const creatorIds = meetings.map((m) => m.createdBy).filter(Boolean);
  const creators = creatorIds.length
    ? await User.find({ _id: { $in: creatorIds } }).select(SAFE_CREATOR_FIELDS).lean()
    : [];
  const creatorById = new Map(creators.map((u) => [String(u._id), u]));

  return sessions
    .map((session) => {
      const meeting = meetingById.get(String(session.meetingId));
      if (!meeting) return null;
      const creator = meeting.createdBy ? creatorById.get(String(meeting.createdBy)) || null : null;
      return { ...decryptSession(session), meeting: decryptMeeting(meeting), creator };
    })
    .filter(Boolean);
}

export async function getMeetingSessionWithContext(id) {
  if (!id) return null;
  const session = await MeetingSession.findById(id).lean();
  if (!session) return null;
  const meeting = await Meeting.findById(session.meetingId).lean();
  if (!meeting) return null;
  const creator = meeting.createdBy
    ? await User.findById(meeting.createdBy).select(SAFE_CREATOR_FIELDS).lean()
    : null;
  return { ...decryptSession(session), meeting: decryptMeeting(meeting), creator };
}

export async function listMeetingSessionsForMeeting(meetingId) {
  if (!meetingId) return [];
  const sessions = await MeetingSession.find({ meetingId }).sort({ sessionIndex: -1 }).lean();
  return sessions.map(decryptSession);
}

export async function getLatestMeetingSessionForRoom(roomId) {
  if (!roomId) return null;
  return decryptSession(await MeetingSession.findOne({ roomId }).sort({ sessionIndex: -1 }).lean());
}

export async function renameMeetingSession(sessionId, title) {
  if (!sessionId) return null;
  const nextTitle = String(title || "").trim();
  if (!nextTitle) throw new Error("Session title is required");
  const session = await MeetingSession.findByIdAndUpdate(
    sessionId,
    { $set: { title: encryptSessionTitle(nextTitle) } },
    { new: true }
  ).lean();
  return decryptSession(session);
}

// Soft delete:
export async function deleteMeetingSessionWithData(sessionId, { actorId, reason } = {}) {
  if (!sessionId) return null;
  const session = await MeetingSession.findById(sessionId).lean();
  if (!session) return null;

  const audit = { actorId, reason: reason || "Deleted by provider" };
  await Promise.all([
    Transcript.softDelete({ meetingSessionId: session._id }, audit),
    SoapNote.softDelete({ meetingSessionId: session._id }, audit),
    PrivateNote.softDelete({ meetingSessionId: session._id }, audit),
    KnowledgeChunk.softDelete({ meetingSessionId: session._id }, audit),
    MeetingSession.softDelete({ _id: session._id }, audit),
  ]);

  const hasRemainingSessions = await MeetingSession.exists({ meetingId: session.meetingId });
  if (!hasRemainingSessions) {
    await Meeting.findByIdAndUpdate(session.meetingId, { $set: { currentSessionIndex: null, endedAt: null } });
  } else {
    const latest = await MeetingSession.findOne({ meetingId: session.meetingId }).sort({ sessionIndex: -1 }).lean();
    await Meeting.findByIdAndUpdate(session.meetingId, {
      $set: { currentSessionIndex: latest?.sessionIndex ?? null },
    });
  }

  return session;
}
