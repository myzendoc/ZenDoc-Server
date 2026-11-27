import { buildTaskBoard, isTaskBoardConfigured } from "../services/taskService.js";
import { sendErrorResponse } from "../utils/errors.js";

export async function getTaskBoard(req, res) {
  try {
    if (!isTaskBoardConfigured()) {
      res.status(503).json({ error: "Task aggregation is not configured on this server" });
      return;
    }
    res.json(await buildTaskBoard(req.user?._id));
  } catch (err) {
    sendErrorResponse(res, err, { fallback: "Failed to build the task list", status: 500, event: "tasks.failed" });
  }
}
