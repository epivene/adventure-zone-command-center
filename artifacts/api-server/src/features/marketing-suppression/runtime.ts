import { pool } from "@workspace/db";
import { MarketingSuppressionService } from "./service";
export const marketingSuppression = new MarketingSuppressionService(pool);
