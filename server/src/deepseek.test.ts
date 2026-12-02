import { describe, it, expect } from 'vitest';
import { DeepSeekSummarizerService } from './deepseek.js';

describe('DeepSeekSummarizerService', () => {
  it('generates structured summary with mock fallback when API key is missing or invalid', async () => {
    const service = new DeepSeekSummarizerService('invalid_mock_key');
    const transcript = `
      Recruiter: Welcome everyone. We are offering 8 LPA CTC for Software Engineers.
      Placement Officer: We will filter students with 7.5 CGPA.
      Developer: The labs are prepared for the coding test.
    `;

    const summary = await service.summarizeMeeting('Mock Placement Call', transcript);

    expect(summary).toBeDefined();
    expect(summary.meetingType).toBe('CAMPUS_PLACEMENT_DRIVE');
    expect(summary.rolesOffered).toBeDefined();
    expect(summary.rolesOffered?.length).toBeGreaterThan(0);
    expect(summary.actionItems.length).toBeGreaterThan(0);
    expect(summary.keyDecisions.length).toBeGreaterThan(0);
  });

  it('rejects empty transcripts with descriptive error', async () => {
    const service = new DeepSeekSummarizerService();
    await expect(service.summarizeMeeting('Empty Meeting', '   ')).rejects.toThrow(
      'Transcript is empty. Cannot generate summary.'
    );
  });
});
