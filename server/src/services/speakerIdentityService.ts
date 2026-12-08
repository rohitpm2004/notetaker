import {
  MeetingParticipant,
  MeetingSummary,
  SpeakerIdentityState,
  SpeakerMappingRecord,
  TranscriptSegment,
} from '../types.js';

export interface SpeakerSummaryItem {
  speakerId: string;
  canonicalName: string;
  identityState: SpeakerIdentityState;
  confidence: number;
  evidenceSource?: string;
  participantId?: string;
  segmentCount: number;
  totalDurationSec: number;
}

const BOT_NAME_RE = /assistant|saathi|notetaker|bot/i;
const GENERIC_SPEAKER_RE = /^(?:speaker[\s_-]*\d+|unknown(?:\s+speaker)?|unassigned)$/i;

export function isBotSpeakerName(name: string): boolean {
  return BOT_NAME_RE.test(name.trim());
}

export function isGenericSpeakerLabel(name?: string): boolean {
  if (!name) return true;
  return GENERIC_SPEAKER_RE.test(name.trim());
}

function defaultSpeakerLabel(speakerId: string): string {
  const m = speakerId.match(/^speaker_0*(\d+)$/i);
  if (m) return `Speaker ${m[1]}`;
  if (/^unknown/i.test(speakerId)) return 'Unknown';
  return speakerId;
}

function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Parses "[Speaker] text" blocks chronologically from cleaned or raw caption transcripts.
 */
export function parseCaptionTurns(captionTranscript: string): Array<{ speaker: string; text: string }> {
  const trimmed = (captionTranscript || '').trim();
  if (!trimmed) return [];

  const normalized = trimmed.replace(/\s+(?=\[[^\]\n]{1,60}\]\s+)/g, '\n');
  const lines = normalized.split(/\r?\n/);
  const turns: Array<{ speaker: string; text: string }> = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^\[([^\]]{1,60})\]\s*(.*)$/);
    if (match) {
      const speaker = match[1].trim();
      const text = match[2].trim();
      if (speaker && text) {
        turns.push({ speaker, text });
      } else if (speaker) {
        turns.push({ speaker, text: '' });
      }
    } else if (turns.length > 0) {
      const last = turns[turns.length - 1];
      last.text = last.text ? `${last.text} ${line}` : line;
    }
  }

  return turns.filter((t) => t.speaker.length > 0 && t.text.length > 0);
}

function computeTokenOverlap(segWords: string[], turnWords: string[]): number {
  if (segWords.length === 0 || turnWords.length === 0) return 0;
  const turnSet = new Set(turnWords);
  let hits = 0;
  for (const w of segWords) {
    if (turnSet.has(w)) hits++;
  }
  if (hits === 0) return 0;
  // Require at least 2 matching tokens unless the segment itself is 1-2 words
  if (segWords.length > 2 && hits < 2) return 0;
  return hits / segWords.length;
}

function makeParticipantId(meetingId: string, displayName: string): string {
  const prefix = meetingId ? `${meetingId}_` : 'cap_';
  return `${prefix}${Buffer.from(displayName).toString('hex').slice(0, 16)}`;
}

/**
 * Reconciles acoustic Whisper diarization segments against ground-truth caption turns
 * and meeting participants without ever fabricating participant names.
 */
export function reconcileSegmentsWithCaptions(
  segments: TranscriptSegment[],
  captionTranscript: string,
  participants: MeetingParticipant[]
): {
  segments: TranscriptSegment[];
  mappings: SpeakerMappingRecord[];
  inferredParticipants: MeetingParticipant[];
} {
  const now = new Date().toISOString();
  const meetingId = participants[0]?.meetingId || '';
  const allTurns = parseCaptionTurns(captionTranscript);
  const humanTurns = allTurns.filter(
    (t) => !isBotSpeakerName(t.speaker) && !isGenericSpeakerLabel(t.speaker)
  );

  // Deduplicate caption human speakers in order of first appearance
  const uniqueCaptionSpeakers: string[] = [];
  const seenLower = new Set<string>();
  for (const turn of humanTurns) {
    const key = turn.speaker.toLowerCase();
    if (!seenLower.has(key)) {
      seenLower.add(key);
      uniqueCaptionSpeakers.push(turn.speaker);
    }
  }

  const nonBotParticipants = participants.filter(
    (p) => !p.isBot && !isBotSpeakerName(p.displayName) && !isGenericSpeakerLabel(p.displayName)
  );
  const participantByLower = new Map<string, MeetingParticipant>();
  for (const p of nonBotParticipants) {
    participantByLower.set(p.displayName.toLowerCase(), p);
  }

  const inferredParticipants: MeetingParticipant[] = [];
  for (const name of uniqueCaptionSpeakers) {
    if (!participantByLower.has(name.toLowerCase())) {
      const inferred: MeetingParticipant = {
        id: makeParticipantId(meetingId, name),
        meetingId,
        displayName: name,
        isBot: false,
        firstJoinedAt: now,
      };
      inferredParticipants.push(inferred);
      participantByLower.set(name.toLowerCase(), inferred);
    }
  }

  // Case 1: No caption turns -> preserve Whisper Speaker 1 / Speaker 2 as UNVERIFIED/UNKNOWN
  if (humanTurns.length === 0 || uniqueCaptionSpeakers.length === 0) {
    const preserved = segments.map((s) => ({ ...s }));
    const seenIds = new Set<string>();
    const mappings: SpeakerMappingRecord[] = [];
    for (const seg of preserved) {
      if (seenIds.has(seg.speakerId)) continue;
      seenIds.add(seg.speakerId);
      const label = seg.speakerName || defaultSpeakerLabel(seg.speakerId);
      const isUnknown = /^unknown/i.test(label) || /^unknown/i.test(seg.speakerId);
      mappings.push({
        id: `map_${seg.speakerId}`,
        meetingId,
        speakerId: seg.speakerId,
        canonicalName: label,
        identityState: isUnknown ? 'UNKNOWN' : 'UNVERIFIED',
        confidence: 0.5,
        evidenceSource: 'ACOUSTIC_DIARIZATION',
        updatedAt: now,
      });
    }
    return { segments: preserved, mappings, inferredParticipants: [] };
  }

  // Case 2: Single unique human speaker in captions and no other human participants
  const otherHumanParticipants = nonBotParticipants.filter(
    (p) => p.displayName.toLowerCase() !== uniqueCaptionSpeakers[0].toLowerCase()
  );
  if (uniqueCaptionSpeakers.length === 1 && otherHumanParticipants.length === 0) {
    const canonicalName = uniqueCaptionSpeakers[0];
    const matchedParticipant = participantByLower.get(canonicalName.toLowerCase());
    if (matchedParticipant && !matchedParticipant.speakerId) {
      matchedParticipant.speakerId = 'speaker_01';
    }
    const collapsed = segments.map((seg) => ({
      ...seg,
      speakerId: 'speaker_01',
      speakerName: canonicalName,
    }));
    const mappings: SpeakerMappingRecord[] = [
      {
        id: 'map_speaker_01',
        meetingId,
        speakerId: 'speaker_01',
        canonicalName,
        participantId: matchedParticipant?.id,
        identityState: 'IDENTIFIED',
        confidence: 0.92,
        evidenceSource: 'CAPTION_SINGLE_SPEAKER',
        updatedAt: now,
      },
    ];
    return { segments: collapsed, mappings, inferredParticipants };
  }

  // Case 3: Multi-speaker alignment using token overlap + chronological window
  const captionSpeakerIds = new Map<string, string>();
  uniqueCaptionSpeakers.forEach((name, idx) => {
    const spkId = `speaker_${String(idx + 1).padStart(2, '0')}`;
    captionSpeakerIds.set(name.toLowerCase(), spkId);
    const p = participantByLower.get(name.toLowerCase());
    if (p && !p.speakerId) p.speakerId = spkId;
  });
  const claimedSpeakerIds = new Set<string>(captionSpeakerIds.values());

  const turnWordsCache = humanTurns.map((t) => normalizeWords(t.text));
  const totalSegs = Math.max(1, segments.length);
  const totalTurns = humanTurns.length;
  const halfWindow = Math.max(8, Math.ceil(totalTurns * 0.25));

  const mappingAccumulator = new Map<
    string,
    {
      canonicalName: string;
      participantId?: string;
      identityState: SpeakerIdentityState;
      bestScore: number;
      evidenceSource: string;
    }
  >();

  let unverifiedCounter = uniqueCaptionSpeakers.length + 1;
  const unverifiedIdRemap = new Map<string, string>();

  const alignedSegments: TranscriptSegment[] = segments.map((seg, idx) => {
    const segWords = normalizeWords(seg.text);
    const center = Math.floor((idx / totalSegs) * totalTurns);
    const startIdx = Math.max(0, center - halfWindow);
    const endIdx = Math.min(totalTurns - 1, center + halfWindow);

    let bestScore = 0;
    let bestSpeaker = '';

    for (let tIdx = startIdx; tIdx <= endIdx; tIdx++) {
      const score = computeTokenOverlap(segWords, turnWordsCache[tIdx]);
      if (score > bestScore) {
        bestScore = score;
        bestSpeaker = humanTurns[tIdx].speaker;
      }
    }

    if (bestScore >= 0.2 && bestSpeaker) {
      const key = bestSpeaker.toLowerCase();
      const mappedSpeakerId = captionSpeakerIds.get(key)!;
      const matchState: SpeakerIdentityState = bestScore >= 0.4 ? 'IDENTIFIED' : 'SUGGESTED';
      const participant = participantByLower.get(key);
      const confidence =
        matchState === 'IDENTIFIED'
          ? Number(Math.min(0.95, 0.72 + bestScore * 0.23).toFixed(3))
          : Number(Math.min(0.75, 0.45 + bestScore * 0.5).toFixed(3));

      const prev = mappingAccumulator.get(mappedSpeakerId);
      if (
        !prev ||
        (prev.identityState !== 'IDENTIFIED' && matchState === 'IDENTIFIED') ||
        confidence > prev.bestScore
      ) {
        mappingAccumulator.set(mappedSpeakerId, {
          canonicalName: bestSpeaker,
          participantId: participant?.id,
          identityState: prev?.identityState === 'IDENTIFIED' ? 'IDENTIFIED' : matchState,
          bestScore: Math.max(prev?.bestScore ?? 0, confidence),
          evidenceSource:
            matchState === 'IDENTIFIED' || prev?.identityState === 'IDENTIFIED'
              ? 'CAPTION_ALIGNMENT'
              : 'CAPTION_CONTEXT_MATCH',
        });
      }

      return {
        ...seg,
        speakerId: mappedSpeakerId,
        speakerName: bestSpeaker,
      };
    }

    // Unmatched segment: retain Speaker N (UNVERIFIED), avoiding speakerId collision with named speakers
    let fallbackId = seg.speakerId;
    if (claimedSpeakerIds.has(fallbackId)) {
      if (!unverifiedIdRemap.has(seg.speakerId)) {
        let candidate = `speaker_${String(unverifiedCounter++).padStart(2, '0')}`;
        while (claimedSpeakerIds.has(candidate)) {
          candidate = `speaker_${String(unverifiedCounter++).padStart(2, '0')}`;
        }
        unverifiedIdRemap.set(seg.speakerId, candidate);
      }
      fallbackId = unverifiedIdRemap.get(seg.speakerId)!;
    }

    const fallbackName =
      seg.speakerName && isGenericSpeakerLabel(seg.speakerName)
        ? seg.speakerName
        : defaultSpeakerLabel(seg.speakerId);

    if (!mappingAccumulator.has(fallbackId)) {
      const isUnknown = /^unknown/i.test(fallbackName);
      mappingAccumulator.set(fallbackId, {
        canonicalName: fallbackName,
        identityState: isUnknown ? 'UNKNOWN' : 'UNVERIFIED',
        bestScore: 0.4,
        evidenceSource: 'ACOUSTIC_DIARIZATION',
      });
    }

    return {
      ...seg,
      speakerId: fallbackId,
      speakerName: fallbackName,
    };
  });

  const mappings: SpeakerMappingRecord[] = Array.from(mappingAccumulator.entries()).map(
    ([speakerId, info]) => ({
      id: `map_${speakerId}`,
      meetingId,
      speakerId,
      canonicalName: info.canonicalName,
      participantId: info.participantId,
      identityState: info.identityState,
      confidence: info.bestScore,
      evidenceSource: info.evidenceSource,
      updatedAt: now,
    })
  );

  return { segments: alignedSegments, mappings, inferredParticipants };
}

/**
 * Rebuilds chronological "[Speaker Name] text" lines from segments.
 */
export function rebuildRawTranscriptFromSegments(segments: TranscriptSegment[]): string {
  if (!segments || segments.length === 0) return '';
  return [...segments]
    .sort((a, b) => a.segmentIndex - b.segmentIndex)
    .map((s) => `[${s.speakerName || defaultSpeakerLabel(s.speakerId)}] ${s.text}`)
    .join('\n');
}

/**
 * Derives a deduplicated speaker summary list combining persisted mappings, transcript segments,
 * and (as fallback for legacy meetings without segments) structuredSummary.speakerDiscussions.
 */
export function deriveSpeakerSummaries(
  meeting: MeetingSummary,
  segments: TranscriptSegment[],
  existingMappings: SpeakerMappingRecord[]
): SpeakerSummaryItem[] {
  const byId = new Map<string, SpeakerSummaryItem>();
  const mappingById = new Map<string, SpeakerMappingRecord>();

  for (const m of existingMappings || []) {
    mappingById.set(m.speakerId, m);
    byId.set(m.speakerId, {
      speakerId: m.speakerId,
      canonicalName: m.canonicalName,
      identityState: m.identityState,
      confidence: Number(m.confidence ?? 0.5),
      evidenceSource: m.evidenceSource,
      participantId: m.participantId,
      segmentCount: 0,
      totalDurationSec: 0,
    });
  }

  if (segments && segments.length > 0) {
    for (const seg of segments) {
      const mapping = mappingById.get(seg.speakerId);
      const name = mapping?.canonicalName || seg.speakerName || defaultSpeakerLabel(seg.speakerId);
      const existing = byId.get(seg.speakerId);
      const duration = Math.max(0, (seg.end || 0) - (seg.start || 0));

      if (existing) {
        existing.segmentCount += 1;
        existing.totalDurationSec = Number((existing.totalDurationSec + duration).toFixed(2));
      } else {
        const isUnknown = /^unknown/i.test(name);
        byId.set(seg.speakerId, {
          speakerId: seg.speakerId,
          canonicalName: name,
          identityState: isUnknown ? 'UNKNOWN' : 'UNVERIFIED',
          confidence: 0.5,
          evidenceSource: 'ACOUSTIC_DIARIZATION',
          segmentCount: 1,
          totalDurationSec: Number(duration.toFixed(2)),
        });
      }
    }
  }
  if (meeting.structuredSummary?.speakerDiscussions?.length) {
    for (const disc of meeting.structuredSummary.speakerDiscussions) {
      const spkId = disc.speakerId || `legacy_${disc.speakerName || 'unknown'}`;
      if (byId.has(spkId)) continue;
      const mapping = mappingById.get(spkId);
      const name = mapping?.canonicalName || disc.speakerName || defaultSpeakerLabel(spkId);
      const duration = Math.max(0, (disc.endTimestamp || 0) - (disc.startTimestamp || 0));
      const isUnknown = /^unknown/i.test(name);
      byId.set(spkId, {
        speakerId: spkId,
        canonicalName: name,
        identityState: isUnknown ? 'UNKNOWN' : 'UNVERIFIED',
        confidence: 0.5,
        evidenceSource: 'LEGACY_SUMMARY',
        segmentCount: 0,
        totalDurationSec: Number(duration.toFixed(2)),
      });
    }
  }

  return Array.from(byId.values());
}

/**
 * Propagates canonical speaker mappings consistently across segments, rawTranscript,
 * speakerDiscussions, participants, and generic unmapped actionItem owners.
 */
export function applySpeakerMappingsToMeeting(
  meeting: MeetingSummary,
  segments: TranscriptSegment[],
  mappings: SpeakerMappingRecord[]
): { meeting: MeetingSummary; segments: TranscriptSegment[] } {
  const mappingById = new Map<string, SpeakerMappingRecord>();
  for (const m of mappings) {
    mappingById.set(m.speakerId, m);
  }

  // Track previous generic/unmapped labels so only explicitly renamed generic owners get updated
  const renamedGenericLabels = new Map<string, string>();
  const registerPriorLabel = (speakerId: string, priorLabel?: string) => {
    const target = mappingById.get(speakerId);
    if (!target || !priorLabel) return;
    const trimmedPrior = priorLabel.trim();
    if (
      trimmedPrior &&
      isGenericSpeakerLabel(trimmedPrior) &&
      trimmedPrior.toLowerCase() !== target.canonicalName.toLowerCase()
    ) {
      renamedGenericLabels.set(trimmedPrior.toLowerCase(), target.canonicalName);
    }
  };

  for (const prevMap of meeting.speakerMappings || []) {
    registerPriorLabel(prevMap.speakerId, prevMap.canonicalName);
  }
  for (const seg of segments) {
    registerPriorLabel(seg.speakerId, seg.speakerName || defaultSpeakerLabel(seg.speakerId));
  }
  for (const disc of meeting.structuredSummary?.speakerDiscussions || []) {
    registerPriorLabel(disc.speakerId, disc.speakerName || defaultSpeakerLabel(disc.speakerId));
  }
  for (const m of mappings) {
    registerPriorLabel(m.speakerId, defaultSpeakerLabel(m.speakerId));
  }

  const updatedSegments = segments.map((seg) => {
    const mapped = mappingById.get(seg.speakerId);
    return mapped ? { ...seg, speakerName: mapped.canonicalName } : { ...seg };
  });

  const updatedRawTranscript =
    updatedSegments.length > 0
      ? rebuildRawTranscriptFromSegments(updatedSegments)
      : meeting.rawTranscript;

  let updatedSummary = meeting.structuredSummary;
  if (updatedSummary) {
    const cloned = { ...updatedSummary };

    if (Array.isArray(cloned.speakerDiscussions)) {
      const coalesced = new Map<
        string,
        {
          speakerId: string;
          speakerName?: string;
          discussions: string[];
          startTimestamp: number;
          endTimestamp: number;
        }
      >();

      for (const disc of cloned.speakerDiscussions) {
        let nextSpeakerId = disc.speakerId;
        let nextSpeakerName = disc.speakerName;
        const directMapping = mappingById.get(disc.speakerId);

        if (directMapping) {
          nextSpeakerName = directMapping.canonicalName;
        } else if (disc.speakerName) {
          const byLabel = mappings.find(
            (m) => m.canonicalName.toLowerCase() === disc.speakerName!.trim().toLowerCase()
          );
          if (byLabel) {
            nextSpeakerId = byLabel.speakerId;
            nextSpeakerName = byLabel.canonicalName;
          } else {
            const renamed = renamedGenericLabels.get(disc.speakerName.trim().toLowerCase());
            if (renamed) {
              const target = mappings.find((m) => m.canonicalName === renamed);
              if (target) {
                nextSpeakerId = target.speakerId;
                nextSpeakerName = target.canonicalName;
              }
            }
          }
        }

        const existingEntry = coalesced.get(nextSpeakerId);
        if (existingEntry) {
          if (disc.discussion && !existingEntry.discussions.includes(disc.discussion)) {
            existingEntry.discussions.push(disc.discussion);
          }
          existingEntry.startTimestamp = Math.min(existingEntry.startTimestamp, disc.startTimestamp);
          existingEntry.endTimestamp = Math.max(existingEntry.endTimestamp, disc.endTimestamp);
        } else {
          coalesced.set(nextSpeakerId, {
            speakerId: nextSpeakerId,
            speakerName: nextSpeakerName,
            discussions: disc.discussion ? [disc.discussion] : [],
            startTimestamp: disc.startTimestamp,
            endTimestamp: disc.endTimestamp,
          });
        }
      }

      cloned.speakerDiscussions = Array.from(coalesced.values()).map((c) => ({
        speakerId: c.speakerId,
        speakerName: c.speakerName,
        discussion: c.discussions.join('\n'),
        startTimestamp: c.startTimestamp,
        endTimestamp: c.endTimestamp,
      }));
    }

    if (Array.isArray(cloned.participants)) {
      cloned.participants = cloned.participants.map((p) => {
        if (p.speakerId && mappingById.has(p.speakerId)) {
          return { ...p, participantName: mappingById.get(p.speakerId)!.canonicalName };
        }
        return { ...p };
      });
    }

    if (Array.isArray(cloned.actionItems) && renamedGenericLabels.size > 0) {
      cloned.actionItems = cloned.actionItems.map((item) => {
        const ownerKey = (item.owner || '').trim().toLowerCase();
        const renamedOwner = renamedGenericLabels.get(ownerKey);
        if (renamedOwner) {
          return { ...item, owner: renamedOwner };
        }
        return { ...item };
      });
    }

    updatedSummary = cloned;
  }

  const updatedMeeting: MeetingSummary = {
    ...meeting,
    rawTranscript: updatedRawTranscript,
    transcriptSegments: updatedSegments.length > 0 ? updatedSegments : meeting.transcriptSegments,
    speakerMappings: mappings,
    structuredSummary: updatedSummary,
  };

  return { meeting: updatedMeeting, segments: updatedSegments };
}

/**
 * Merges sourceSpeakerId into targetSpeakerId across segments, mappings, speakerDiscussions,
 * rawTranscript, and generic action item owners.
 */
export function mergeSpeakersInMeeting(
  meeting: MeetingSummary,
  segments: TranscriptSegment[],
  mappings: SpeakerMappingRecord[],
  sourceSpeakerId: string,
  targetSpeakerId: string,
  verifiedBy?: string
): {
  meeting: MeetingSummary;
  segments: TranscriptSegment[];
  mappings: SpeakerMappingRecord[];
} {
  if (!sourceSpeakerId || !targetSpeakerId) {
    throw new Error('Both sourceSpeakerId and targetSpeakerId are required.');
  }
  if (sourceSpeakerId === targetSpeakerId) {
    throw new Error('Cannot merge a speaker into itself.');
  }

  const knownIds = new Set<string>();
  for (const m of mappings) knownIds.add(m.speakerId);
  for (const s of segments) knownIds.add(s.speakerId);
  for (const d of meeting.structuredSummary?.speakerDiscussions || []) knownIds.add(d.speakerId);

  if (!knownIds.has(sourceSpeakerId)) {
    throw new Error(`Source speaker "${sourceSpeakerId}" not found in meeting.`);
  }
  if (!knownIds.has(targetSpeakerId)) {
    throw new Error(`Target speaker "${targetSpeakerId}" not found in meeting.`);
  }

  const now = new Date().toISOString();
  const sourceMapping = mappings.find((m) => m.speakerId === sourceSpeakerId);
  const existingTarget = mappings.find((m) => m.speakerId === targetSpeakerId);
  const targetSegmentName = segments.find((s) => s.speakerId === targetSpeakerId)?.speakerName;
  const targetDiscussionName = meeting.structuredSummary?.speakerDiscussions?.find(
    (d) => d.speakerId === targetSpeakerId
  )?.speakerName;

  const targetCanonicalName =
    existingTarget?.canonicalName ||
    targetSegmentName ||
    targetDiscussionName ||
    defaultSpeakerLabel(targetSpeakerId);

  const sourceGenericName =
    sourceMapping?.canonicalName ||
    segments.find((s) => s.speakerId === sourceSpeakerId)?.speakerName ||
    defaultSpeakerLabel(sourceSpeakerId);

  const updatedMappings = mappings
    .filter((m) => m.speakerId !== sourceSpeakerId)
    .map((m) =>
      m.speakerId === targetSpeakerId
        ? {
            ...m,
            canonicalName: targetCanonicalName,
            verifiedBy: verifiedBy ?? m.verifiedBy,
            updatedAt: now,
          }
        : { ...m }
    );

  if (!updatedMappings.some((m) => m.speakerId === targetSpeakerId)) {
    updatedMappings.push({
      id: `map_${targetSpeakerId}`,
      meetingId: meeting.id,
      speakerId: targetSpeakerId,
      canonicalName: targetCanonicalName,
      identityState: isGenericSpeakerLabel(targetCanonicalName) ? 'UNVERIFIED' : 'IDENTIFIED',
      confidence: 0.9,
      evidenceSource: 'USER_MERGE',
      verifiedBy,
      updatedAt: now,
    });
  }

  const remappedSegments = segments.map((seg) =>
    seg.speakerId === sourceSpeakerId || seg.speakerId === targetSpeakerId
      ? { ...seg, speakerId: targetSpeakerId, speakerName: targetCanonicalName }
      : { ...seg }
  );

  // Remap speakerDiscussions before applying mappings so sourceSpeakerId merges cleanly into targetSpeakerId
  let preMergedMeeting: MeetingSummary = { ...meeting };
  if (preMergedMeeting.structuredSummary) {
    const clonedSummary = { ...preMergedMeeting.structuredSummary };
    if (Array.isArray(clonedSummary.speakerDiscussions)) {
      clonedSummary.speakerDiscussions = clonedSummary.speakerDiscussions.map((d) =>
        d.speakerId === sourceSpeakerId
          ? { ...d, speakerId: targetSpeakerId, speakerName: targetCanonicalName }
          : { ...d }
      );
    }
    if (Array.isArray(clonedSummary.actionItems) && isGenericSpeakerLabel(sourceGenericName)) {
      clonedSummary.actionItems = clonedSummary.actionItems.map((item) =>
        (item.owner || '').trim().toLowerCase() === sourceGenericName.trim().toLowerCase()
          ? { ...item, owner: targetCanonicalName }
          : { ...item }
      );
    }
    preMergedMeeting.structuredSummary = clonedSummary;
  }

  if (Array.isArray(preMergedMeeting.participants)) {
    preMergedMeeting.participants = preMergedMeeting.participants.map((p) =>
      p.speakerId === sourceSpeakerId ? { ...p, speakerId: targetSpeakerId } : { ...p }
    );
  }

  const applied = applySpeakerMappingsToMeeting(preMergedMeeting, remappedSegments, updatedMappings);
  return {
    meeting: applied.meeting,
    segments: applied.segments,
    mappings: updatedMappings,
  };
}
