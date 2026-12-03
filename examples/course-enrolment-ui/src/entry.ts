import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { Component } from "effect/ui";
import { BrowserHost } from "effect/ui/html";
import { CourseEnrolment, DefineCourse, GetCourse, ListCourses, RereadCourses, SeatMapFeed, SubscribeStudent } from "./main.ts";

// The page with its reads, its writes and its live feed; what is left to provide is the HTTP client, the browser's.
export const CourseEnrolmentLive = CourseEnrolment.pipe(
  Component.provide(Layer.mergeAll(ListCourses.layer, GetCourse.layer, DefineCourse.layer, SubscribeStudent.layer, RereadCourses.layer, SeatMapFeed.layer))
);

BrowserHost.mount(CourseEnrolmentLive, {}, document.getElementById("root")!).pipe(Layer.provide(FetchHttpClient.layer), Layer.launch, Effect.runFork);
