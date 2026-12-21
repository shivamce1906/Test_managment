import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { authenticate } from '../middlewares/auth.middleware';
import { requireRole, requireKind } from '../middlewares/role.middleware';
import { validate } from '../middlewares/validate.middleware';
import { idParamSchema } from '../validations';
import * as migrationService from '../services/migration.service';

const createImportJobSchema = z.object({
  type: z.enum(['customers', 'services', 'products', 'staff', 'plans', 'wallet']),
  fileKey: z.string().min(1),
});

const bulkJsonImportSchema = z.object({
  type: z.enum(['customers', 'services', 'products', 'staff']),
  rows: z.array(z.record(z.any())).min(1).max(1000),
});

export const importRouter = Router();

importRouter.use(authenticate(), requireKind('tenant'), requireRole('owner'));

importRouter.post('/jobs', validate({ body: createImportJobSchema }), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const job = await migrationService.createImportJob(req.ctx, req.ctx.businessId!, req.body.type, req.body.fileKey);
    res.status(201).json(job);
  } catch (err) {
    next(err);
  }
});

importRouter.post('/jobs/:id/confirm', validate({ params: idParamSchema }), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const job = await migrationService.confirmImportJob(req.ctx, req.params.id);
    res.json(job);
  } catch (err) {
    next(err);
  }
});

importRouter.get('/jobs', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const jobs = await migrationService.getImportJobs(req.ctx, req.ctx.businessId!);
    res.json(jobs);
  } catch (err) {
    next(err);
  }
});

importRouter.post('/bulk', validate({ body: bulkJsonImportSchema }), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await migrationService.bulkImportJson(req.ctx, req.body.type, req.body.rows);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});
