import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req } from "@nestjs/common"
import { Throttle } from "@nestjs/throttler"
import { Transform } from "class-transformer"
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, IsUUID, MaxLength } from "class-validator"

import { CurrentUser, Public, RequirePermissions } from "../common/decorators"
import { requestIp, type AppRequest, type RequestUser } from "../common/request-user"
import { DeliverabilityService } from "./deliverability.service"
import { EmailCheckService } from "./email-check.service"
import { OutreachService } from "./outreach.service"

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value)

class PushManyDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @IsUUID("all", { each: true }) leadIds!: string[]
}
class AutoDto {
  @IsBoolean() on!: boolean
  /** "sequence" (leads reaching Target) or "booking" (replies marked Interested). */
  @IsOptional() @IsIn(["sequence", "booking"]) which?: "sequence" | "booking"
}
class PushOneDto {
  @IsOptional() @IsIn(["sequence", "booking"]) kind?: "sequence" | "booking"
}
class SenderDto {
  @IsString() @MaxLength(60) userId!: string
  /** The one mailbox that sends (usm_…); empty: any of the user's mailboxes. */
  @IsOptional() @IsString() @MaxLength(60) mailboxId?: string | null
}
class LinkedinSenderDto {
  @IsOptional() @IsString() @MaxLength(60) userId?: string | null
}
class PauseDto {
  @IsBoolean() paused!: boolean
  @Transform(trim) @IsOptional() @IsString() @MaxLength(500) reason?: string
}
class StopDto {
  @IsBoolean() stop!: boolean
  @Transform(trim) @IsOptional() @IsString() @MaxLength(500) reason?: string
}

// Outreach through lemlist. Looking: "View brands and people". Sending leads, pausing everything and stopping a
// company: "Approve the weekly batch". The connection (sender, webhook): "Change configuration and lists".

@Controller("outreach")
export class OutreachController {
  constructor(
    private readonly o: OutreachService,
    private readonly deliverability: DeliverabilityService,
    private readonly emailCheck: EmailCheckService,
  ) {}

  /** "Check email" on a contact: lemlist verifies the address (deliverable, risky or undeliverable). Uses credits. */
  @Post("people/:id/check-email")
  @RequirePermissions("records.edit")
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  checkEmail(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.emailCheck.checkNow(id, me, requestIp(req))
  }

  /** Sending domain health: SPF, DKIM, DMARC, MX and the lemlist mailbox (connected, warm-up). Read-only lookups. */
  @Get("deliverability")
  @RequirePermissions("settings.view")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  health(@Query("domain") domain?: string) {
    return this.deliverability.check(typeof domain === "string" ? domain.slice(0, 253) : null)
  }

  @Get("status")
  @RequirePermissions("settings.view")
  status() {
    return this.o.status()
  }

  @Post("sender")
  @RequirePermissions("settings.edit")
  sender(@Body() dto: SenderDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.o.setSender(dto.userId, dto.mailboxId || null, me, requestIp(req))
  }

  /** The default LinkedIn account for LinkedIn steps (a lemlist team member with LinkedIn connected); null: the sender's. */
  @Post("linkedin-sender")
  @RequirePermissions("settings.edit")
  linkedinSender(@Body() dto: LinkedinSenderDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.o.setLinkedinSender(dto.userId || null, me, requestIp(req))
  }

  @Post("webhook")
  @RequirePermissions("settings.edit")
  webhook(@CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.o.registerWebhook(me, requestIp(req))
  }

  @Post("auto")
  @RequirePermissions("outreach.approve_batch")
  auto(@Body() dto: AutoDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.o.setAuto(dto.on, me, requestIp(req), dto.which ?? "sequence")
  }

  @Post("pause")
  @RequirePermissions("outreach.approve_batch")
  pause(@Body() dto: PauseDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.o.setPaused(dto.paused, dto.reason, me, requestIp(req))
  }

  @Post("organisations/:id/stop")
  @RequirePermissions("outreach.approve_batch")
  stop(@Param("id", ParseUUIDPipe) id: string, @Body() dto: StopDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.o.stopCompany(id, dto.stop, dto.reason, me, requestIp(req))
  }

  @Post("leads/:id/push")
  @RequirePermissions("outreach.approve_batch")
  push(@Param("id", ParseUUIDPipe) id: string, @Body() dto: PushOneDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.o.push(id, me, requestIp(req), dto.kind ?? "sequence")
  }

  @Post("push")
  @RequirePermissions("outreach.approve_batch")
  pushMany(@Body() dto: PushManyDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.o.pushMany(dto.leadIds, me, requestIp(req))
  }

  /** The brand's outreach timeline: what was sent and every lemlist event. */
  @Get("brands/:brandId")
  @RequirePermissions("records.view")
  forBrand(@Param("brandId", ParseUUIDPipe) brandId: string) {
    return this.o.forBrand(brandId)
  }
}

/** lemlist posts events here. No session; checked by the shared secret lemlist echoes in the body. */
@Controller("webhooks")
@Throttle({ default: { limit: 600, ttl: 60_000 } })
export class LemlistWebhookController {
  constructor(private readonly o: OutreachService) {}

  @Public()
  @Post("lemlist")
  @HttpCode(200)
  receive(@Body() body: unknown) {
    return this.o.receive(body)
  }
}
