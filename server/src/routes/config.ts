import { Router, Request, Response } from 'express';
import { WhisperTranscriptionService } from '../transcription.js';
import { DeepSeekSummarizerService } from '../deepseek.js';
import { requireUserAuth, requireAdminRole } from '../services/security.js';

export function createConfigRouter(
  transcriptionService: WhisperTranscriptionService,
  summarizer: DeepSeekSummarizerService
): Router {
  const router = Router();

  router.post('/groq', requireUserAuth, requireAdminRole, (req: Request, res: Response) => {
    const { apiKey } = req.body;
    if (!apiKey) {
      res.status(400).json({ error: 'API key is required' });
      return;
    }
    transcriptionService.setApiKey(apiKey);
    res.json({ message: 'Groq API Key updated successfully.' });
  });

  router.post('/deepseek', requireUserAuth, requireAdminRole, (req: Request, res: Response) => {
    const { apiKey } = req.body;
    if (!apiKey) {
      res.status(400).json({ error: 'API key is required' });
      return;
    }
    summarizer.setApiKey(apiKey);
    res.json({ message: 'DeepSeek API Key updated successfully.' });
  });

  return router;
}
