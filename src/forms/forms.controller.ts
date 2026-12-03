import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req } from "@nestjs/common"
import { Throttle } from "@nestjs/throttler"

import { CurrentUser, Public, RequirePermissions } from "../common/decorators"
import { requestIp, type AppRequest, type RequestUser } from "../common/request-user"
import { AcceptEnquiryDto, CreateFormDto, DeclineEnquiryDto, SendFormDto, SetFormActiveDto, SubmitFormDto, UpdateFormDto } from "./forms.dto"
import { FormsService } from "./forms.service"

// Settings → Forms (building needs "Change configuration and lists"), Enquiries (triage needs "Triage enquiries"),
// the forms sent on a lead, and the public form pages (no sign-in, throttled).

@Controller("forms")
export class FormsController {
  constructor(private readonly forms: FormsService) {}

  @Get()
  @RequirePermissions("records.view")
  list() {
    return this.forms.list()
  }

  @Get("meta")
  @RequirePermissions("records.view")
  meta() {
    return this.forms.meta()
  }

  @Get("stage-live")
  @RequirePermissions("records.view")
  stageLive() {
    return this.forms.liveStageForms()
  }

  @Get("enquiries")
  @RequirePermissions("outreach.triage")
  enquiries(@Query("status") status?: string) {
    return this.forms.enquiries(status ?? "new")
  }

  @Post("enquiries/:id/accept")
  @RequirePermissions("outreach.triage")
  accept(@Param("id", ParseUUIDPipe) id: string, @Body() dto: AcceptEnquiryDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.forms.accept(id, dto, me, requestIp(req))
  }

  @Post("enquiries/:id/decline")
  @RequirePermissions("outreach.triage")
  decline(@Param("id", ParseUUIDPipe) id: string, @Body() dto: DeclineEnquiryDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.forms.decline(id, dto, me, requestIp(req))
  }

  @Get("lead/:leadId")
  @RequirePermissions("records.view")
  forLead(@Param("leadId", ParseUUIDPipe) leadId: string) {
    return this.forms.forLead(leadId)
  }

  @Post("lead/:leadId/send")
  @RequirePermissions("records.edit")
  send(@Param("leadId", ParseUUIDPipe) leadId: string, @Body() dto: SendFormDto, @CurrentUser() me: RequestUser) {
    return this.forms.sendByHand(leadId, dto.formId, dto.personIds, me)
  }

  @Get(":id")
  @RequirePermissions("records.view")
  get(@Param("id", ParseUUIDPipe) id: string) {
    return this.forms.get(id)
  }

  @Post()
  @RequirePermissions("settings.edit")
  create(@Body() dto: CreateFormDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.forms.create(dto, me, requestIp(req))
  }

  @Patch(":id")
  @RequirePermissions("settings.edit")
  update(@Param("id", ParseUUIDPipe) id: string, @Body() dto: UpdateFormDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.forms.update(id, dto, me, requestIp(req))
  }

  @Post(":id/publish")
  @RequirePermissions("settings.edit")
  publish(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.forms.publish(id, me, requestIp(req))
  }

  @Post(":id/duplicate")
  @RequirePermissions("settings.edit")
  duplicate(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.forms.duplicate(id, me, requestIp(req))
  }

  @Post(":id/active")
  @RequirePermissions("settings.edit")
  active(@Param("id", ParseUUIDPipe) id: string, @Body() dto: SetFormActiveDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.forms.setActive(id, dto.active, me, requestIp(req))
  }

  /** Archives it (never erased). */
  @Post(":id/delete")
  @RequirePermissions("settings.edit")
  remove(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.forms.remove(id, me, requestIp(req))
  }
}

@Controller("public/forms")
@Throttle({ default: { limit: 60, ttl: 60_000 } })
export class PublicFormsController {
  constructor(private readonly forms: FormsService) {}

  @Public()
  @Get(":slug")
  get(@Param("slug") slug: string, @Query("t") token?: string) {
    return this.forms.publicGet(slug.slice(0, 80), token?.slice(0, 100))
  }

  @Public()
  @Post(":slug")
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  submit(@Param("slug") slug: string, @Body() dto: SubmitFormDto, @Req() req: AppRequest) {
    return this.forms.publicSubmit(slug.slice(0, 80), dto, requestIp(req))
  }
}
