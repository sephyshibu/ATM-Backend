import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req } from "@nestjs/common"
import { Transform, Type } from "class-transformer"
import { ArrayMaxSize, ArrayMinSize, IsArray, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateNested } from "class-validator"

import { CurrentUser, RequirePermissions } from "../common/decorators"
import { requestIp, type AppRequest, type RequestUser } from "../common/request-user"
import { ReleaseService } from "./release.service"

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value)

class ExtraStepDto {
  @Transform(trim) @IsString() @MaxLength(200) subject!: string
  @Transform(trim) @IsString() @MaxLength(5000) body!: string
  @Type(() => Number) @IsInt() @Min(1) @Max(60) delayDays!: number
  /** Where it goes: after the template's email N (0 = first, on the launch date; empty = at the end). */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(15) after?: number | null
}
class StepEditDto {
  @Type(() => Number) @IsInt() @Min(1) @Max(15) step!: number
  @Transform(trim) @IsString() @MaxLength(200) subject!: string
  @Transform(trim) @IsString() @MaxLength(5000) body!: string
}
class UpdateDto {
  /** Another approved outreach template; null: the template matrix's. */
  @IsOptional() @IsUUID() templateId?: string | null
  @IsOptional() @IsArray() @ArrayMaxSize(5) @ValidateNested({ each: true }) @Type(() => ExtraStepDto) extraSteps?: ExtraStepDto[]
  @IsOptional() @IsArray() @ArrayMaxSize(15) @ValidateNested({ each: true }) @Type(() => StepEditDto) stepEdits?: StepEditDto[]
  /** The lemlist team member (usr_…) whose LinkedIn does the LinkedIn steps; null: the default. */
  @IsOptional() @IsString() @MaxLength(60) linkedinSenderId?: string | null
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) launchDate?: string | null
  @Transform(trim) @IsOptional() @IsString() @MaxLength(500) note?: string | null
}
class ApproveDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "Pick a launch date." }) launchDate!: string
}
class ApproveManyDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @IsUUID("all", { each: true }) ids!: string[]
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "Pick a launch date." }) launchDate!: string
}
class CancelDto {
  @Transform(trim) @IsString() @MaxLength(500) reason!: string
}

// Review & launch: seeing the queue needs "View brands and people"; changing, approving or cancelling needs
// "Approve the weekly batch" (checked in the service too).

@Controller("outreach/releases")
export class ReleaseController {
  constructor(private readonly r: ReleaseService) {}

  @Get()
  @RequirePermissions("records.view")
  list(@Query("status") status?: string) {
    return this.r.list(status ?? "review")
  }

  @Post("approve")
  @HttpCode(200)
  @RequirePermissions("outreach.approve_batch")
  approveMany(@Body() dto: ApproveManyDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.r.approveMany(dto.ids, dto.launchDate, me, requestIp(req))
  }

  @Get(":id")
  @RequirePermissions("records.view")
  get(@Param("id", ParseUUIDPipe) id: string) {
    return this.r.get(id)
  }

  @Post(":id/update")
  @HttpCode(200)
  @RequirePermissions("outreach.approve_batch")
  update(@Param("id", ParseUUIDPipe) id: string, @Body() dto: UpdateDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.r.update(id, dto, me, requestIp(req))
  }

  @Post(":id/approve")
  @HttpCode(200)
  @RequirePermissions("outreach.approve_batch")
  approve(@Param("id", ParseUUIDPipe) id: string, @Body() dto: ApproveDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.r.approve(id, dto.launchDate, me, requestIp(req))
  }

  @Post(":id/cancel")
  @HttpCode(200)
  @RequirePermissions("outreach.approve_batch")
  cancel(@Param("id", ParseUUIDPipe) id: string, @Body() dto: CancelDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.r.cancel(id, dto.reason, me, requestIp(req))
  }

  @Post(":id/reopen")
  @HttpCode(200)
  @RequirePermissions("outreach.approve_batch")
  reopen(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.r.reopen(id, me, requestIp(req))
  }
}
