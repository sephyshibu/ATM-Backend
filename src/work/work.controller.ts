import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Req, UploadedFile, UseInterceptors } from "@nestjs/common"
import { FileInterceptor } from "@nestjs/platform-express"
import { Transform } from "class-transformer"
import { ArrayMaxSize, IsArray, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from "class-validator"
import { Throttle } from "@nestjs/throttler"

import { CurrentUser, Public, RequirePermissions } from "../common/decorators"
import { requestIp, type AppRequest, type RequestUser } from "../common/request-user"
import type { UploadedFile as Uploaded } from "../knowledge/dossiers.service"
import { NotificationsService } from "./notifications.service"
import { WorkService } from "./work.service"

// Who sees what: "View brands and people" sees every brand. Someone with only "Do tasks given to you" sees nothing
// but My day and the tasks given to them (each on its own page, with the brand in brief, its conversation, the replies
// and the files); the service checks that the task is theirs on every call, and answers "not found" otherwise.
//
// Replies, tasks, reply drafts and notifications. Reading a brand's conversation needs "View brands and people";
// setting tasks needs "Handle replies"; a task's assignee may mark it done and write its reply; sending a reply needs
// "Approve the weekly batch". Everyone signed in sees their own notifications and My day.

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value)
const emptyToNull = ({ value }: { value: unknown }) => (typeof value === "string" && !value.trim() ? null : typeof value === "string" ? value.trim() : value)

class TaskDto {
  @IsUUID() brandId!: string
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(200) title!: string
  @Transform(trim) @IsOptional() @IsString() @MaxLength(5000) details?: string
  @Transform(emptyToNull) @IsOptional() @IsUUID() assigneeId?: string | null
  @Transform(emptyToNull) @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) dueDate?: string | null
  @Transform(emptyToNull) @IsOptional() @IsString() @MaxLength(80) sourceActivityId?: string | null
  @Transform(emptyToNull) @IsOptional() @IsString() @MaxLength(500) sourceExcerpt?: string | null
}
class TaskUpdateDto {
  @Transform(trim) @IsOptional() @IsString() @MinLength(2) @MaxLength(200) title?: string
  @Transform(trim) @IsOptional() @IsString() @MaxLength(5000) details?: string
  @Transform(emptyToNull) @IsOptional() @IsUUID() assigneeId?: string | null
  @Transform(emptyToNull) @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) dueDate?: string | null
}
class NoteDto {
  @Transform(trim) @IsOptional() @IsString() @MaxLength(2000) note?: string
}
class DraftDto {
  @IsUUID() brandId!: string
  @Transform(emptyToNull) @IsOptional() @IsUUID() taskId?: string | null
  @Transform(emptyToNull) @IsOptional() @IsString() @MaxLength(80) replyToActivityId?: string | null
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(20000) message!: string
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsUUID("all", { each: true }) fileIds?: string[]
}
class DraftUpdateDto {
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(20000) message!: string
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsUUID("all", { each: true }) fileIds?: string[]
}

const FILE_LIMIT = { limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 2, parts: 3 } }

@Controller("work")
export class WorkController {
  constructor(
    private readonly work: WorkService,
    private readonly notes: NotificationsService,
  ) {}

  // ---------------------------------------------------------------- Conversation

  @Get("brands/:id/conversation")
  @RequirePermissions("records.view")
  conversation(@Param("id", ParseUUIDPipe) id: string) {
    return this.work.conversation(id)
  }

  @Get("people")
  @RequirePermissions("records.view")
  people() {
    return this.work.assignable()
  }

  // ---------------------------------------------------------------- Tasks

  @Post("tasks")
  @RequirePermissions("outreach.handle_replies")
  createTask(@Body() dto: TaskDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.work.createTask(dto, me, requestIp(req))
  }

  @Post("tasks/:id/update")
  @RequirePermissions("outreach.handle_replies")
  updateTask(@Param("id", ParseUUIDPipe) id: string, @Body() dto: TaskUpdateDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.work.updateTask(id, dto, me, requestIp(req))
  }

  /** One task with everything needed to do it. The service checks it's theirs to see. */
  @Get("tasks/:id")
  task(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser) {
    return this.work.taskPage(id, me)
  }

  /** Attaches a file (multipart field "file"; held in memory, never on the server's disk; 25 MB at most). */
  @Post("tasks/:id/files")
  @UseInterceptors(FileInterceptor("file", FILE_LIMIT))
  attach(@Param("id", ParseUUIDPipe) id: string, @UploadedFile() file: Uploaded | undefined, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.work.attachFile(id, file, me, requestIp(req))
  }

  /** A file link from a sent reply: no sign-in; the token is the key. A few tries a minute per address. */
  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Get("shared-files/:token")
  sharedFile(@Param("token") token: string, @Req() req: AppRequest) {
    return this.work.sharedFile(token, requestIp(req))
  }

  @Get("files/:id/download")
  download(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.work.fileLink(id, me, requestIp(req))
  }

  @Post("files/:id/remove")
  removeFile(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.work.removeFile(id, me, requestIp(req))
  }

  @Post("tasks/:id/done")
  // No route permission: the service checks the task or draft is theirs.
  done(@Param("id", ParseUUIDPipe) id: string, @Body() dto: NoteDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.work.completeTask(id, dto.note, me, requestIp(req))
  }

  @Post("tasks/:id/reopen")
  @RequirePermissions("outreach.handle_replies")
  reopen(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.work.reopenTask(id, me, requestIp(req))
  }

  @Post("tasks/:id/cancel")
  @RequirePermissions("outreach.handle_replies")
  cancel(@Param("id", ParseUUIDPipe) id: string, @Body() dto: NoteDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.work.cancelTask(id, dto.note, me, requestIp(req))
  }

  // ---------------------------------------------------------------- Reply drafts

  @Post("drafts")
  // No route permission: the service checks the task or draft is theirs.
  createDraft(@Body() dto: DraftDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.work.createDraft(dto, me, requestIp(req))
  }

  @Post("drafts/:id/update")
  // No route permission: the service checks the task or draft is theirs.
  updateDraft(@Param("id", ParseUUIDPipe) id: string, @Body() dto: DraftUpdateDto, @CurrentUser() me: RequestUser) {
    return this.work.updateDraft(id, dto.message, dto.fileIds, me)
  }

  @Post("drafts/:id/submit")
  // No route permission: the service checks the task or draft is theirs.
  submit(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.work.submitDraft(id, me, requestIp(req))
  }

  @Post("drafts/:id/approve")
  @RequirePermissions("outreach.approve_batch")
  approve(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.work.approveDraft(id, me, requestIp(req))
  }

  @Post("drafts/:id/reject")
  @RequirePermissions("outreach.approve_batch")
  reject(@Param("id", ParseUUIDPipe) id: string, @Body() dto: NoteDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.work.rejectDraft(id, dto.note, me, requestIp(req))
  }

  @Post("drafts/:id/discard")
  // No route permission: the service checks the task or draft is theirs.
  discard(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser) {
    return this.work.deleteDraft(id, me)
  }

  // ---------------------------------------------------------------- My day and notifications

  @Get("my-day")
  // No route permission: the service checks the task or draft is theirs.
  myDay(@CurrentUser() me: RequestUser) {
    return this.work.myDay(me)
  }

  @Get("notifications")
  notifications(@CurrentUser() me: RequestUser) {
    return this.notes.list(me)
  }

  @Get("notifications/unread")
  unread(@CurrentUser() me: RequestUser) {
    return this.notes.unread(me)
  }

  @Post("notifications/read")
  readAll(@CurrentUser() me: RequestUser) {
    return this.notes.markRead(me)
  }

  @Post("notifications/:id/read")
  read(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser) {
    return this.notes.markRead(me, id)
  }
}
