// What the page needs, pinned: the bare page needs its two queries, its three Commands and the live feed, and nothing else; with their Layers, only the HTTP
// client, which entry.ts gives it.
import type { HttpClient } from "effect/http";
import type { Component } from "effect/ui";
import type { CourseEnrolmentLive } from "../src/entry.ts";
import type { CourseEnrolment, DefineCourse, GetCourse, ListCourses, RereadCourses, SeatMapFeed, SubscribeStudent } from "../src/main.ts";

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

export const bare: Equals<Component.Requirements<typeof CourseEnrolment>, ListCourses | GetCourse | DefineCourse | SubscribeStudent | RereadCourses | SeatMapFeed> = true;
export const provided: Equals<Component.Requirements<typeof CourseEnrolmentLive>, HttpClient.HttpClient> = true;
// @ts-expect-error -- the live feed is a requirement of its own: a page without it does not have everything it needs
export const withoutTheFeed: Equals<Component.Requirements<typeof CourseEnrolment>, ListCourses | GetCourse | DefineCourse | SubscribeStudent | RereadCourses> = true;
