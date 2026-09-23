import type { Request, Response, NextFunction } from "express";
import { query } from "../db/pool.js";

/** Admin gate: trust DB role (JWT role can be stale after promote). */
export async function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.user?.id) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }

  try {
    const result = await query<{ role: string }>(
      `SELECT role FROM users WHERE id = $1`,
      [req.user.id]
    );
    const role = result.rows[0]?.role;
    if (role !== "admin") {
      return res.status(403).json({ success: false, error: "Admin access required" });
    }
    req.user.role = "admin";
    next();
  } catch (error) {
    console.error("requireAdmin failed", error);
    return res.status(500).json({ success: false, error: "Failed to verify admin" });
  }
}
