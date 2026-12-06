import { defineView } from "@crablet/views/ProjectedView";
import { integer, text, viewTable } from "@crablet/views/ViewTable";
import { CourseCancelled, CourseDefined, StudentSubscribed, SubscriptionReleased } from "../enrolment/Enrolment.ts";
import { COURSE_SEATS_VIEW } from "../../CourseApi.ts";

// The name is defined next to the API (CourseApi.ts), which must not import this server-side file.
export { COURSE_SEATS_VIEW };

// #region projector
// The table, as the migrations (db/migration/V100, V101) made it. A test compares the two (`checkViewTables`), so a column a migration renames fails there.
export const courseSeatsTable = viewTable("course_seats_view", {
  key: { course_id: text() },
  columns: { capacity: integer(), subscribers: integer().default(0) }
});

// Seats per course: what each event does to the table. The handlers are pure (the decoded event in, operations out), and the view listens to their event types.
// A subscription adds one and a release takes one away, never copying a total, so the order the events arrive in does not matter; `ignore` keeps the first capacity.
// An event delivered twice is applied once: the batch and the view's cursor commit in one transaction (ADR-0023).
export const CourseSeatsView = defineView(COURSE_SEATS_VIEW, { tables: [courseSeatsTable] })
  .on(CourseDefined, (d) => courseSeatsTable.insert({ course_id: d.courseId, capacity: d.capacity }, { onConflict: "ignore" }))
  .on(StudentSubscribed, (d) => courseSeatsTable.update({ course_id: d.courseId }, { add: { subscribers: 1 } }))
  .on(SubscriptionReleased, (d) => courseSeatsTable.update({ course_id: d.courseId }, { add: { subscribers: -1 } }))
  // A cancelled course gives every seat back (each subscription ended with it).
  .on(CourseCancelled, (d) => courseSeatsTable.update({ course_id: d.courseId }, { set: { subscribers: 0 } }));
// #endregion projector
