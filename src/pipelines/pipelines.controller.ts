import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put, Req } from "@nestjs/common"

import { CurrentUser, RequirePermissions } from "../common/decorators"
import { requestIp, type AppRequest, type RequestUser } from "../common/request-user"
import { CreatePipelineDto, RenamePipelineDto, SetActiveDto, SetStagesDto } from "./pipelines.dto"
import { PipelinesService } from "./pipelines.service"

// Settings → Pipelines. Reading needs "View brands and people" (Move to Target lists the live pipelines);
// building and publishing need "Change configuration and lists".

@Controller("pipelines")
export class PipelinesController {
  constructor(private readonly pipelines: PipelinesService) {}

  @Get()
  @RequirePermissions("records.view")
  list() {
    return this.pipelines.list()
  }

  @Get("live")
  @RequirePermissions("records.view")
  live() {
    return this.pipelines.live()
  }

  @Get("building-blocks")
  @RequirePermissions("records.view")
  blocks() {
    return this.pipelines.buildingBlocks()
  }

  @Get(":id")
  @RequirePermissions("records.view")
  get(@Param("id", ParseUUIDPipe) id: string) {
    return this.pipelines.get(id)
  }

  @Post()
  @RequirePermissions("settings.edit")
  create(@Body() dto: CreatePipelineDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.pipelines.create(dto, me, requestIp(req))
  }

  @Patch(":id")
  @RequirePermissions("settings.edit")
  rename(@Param("id", ParseUUIDPipe) id: string, @Body() dto: RenamePipelineDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.pipelines.rename(id, dto, me, requestIp(req))
  }

  @Put(":id/stages")
  @RequirePermissions("settings.edit")
  stages(@Param("id", ParseUUIDPipe) id: string, @Body() dto: SetStagesDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.pipelines.setStages(id, dto.stages, me, requestIp(req))
  }

  @Post(":id/publish")
  @RequirePermissions("settings.edit")
  publish(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.pipelines.publish(id, me, requestIp(req))
  }

  @Post(":id/duplicate")
  @RequirePermissions("settings.edit")
  duplicate(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.pipelines.duplicate(id, me, requestIp(req))
  }

  @Post(":id/active")
  @RequirePermissions("settings.edit")
  active(@Param("id", ParseUUIDPipe) id: string, @Body() dto: SetActiveDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.pipelines.setActive(id, dto.active, me, requestIp(req))
  }

  @Post(":id/default")
  @RequirePermissions("settings.edit")
  makeDefault(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.pipelines.makeDefault(id, me, requestIp(req))
  }

  /** Archives it (never erased). */
  @Post(":id/delete")
  @RequirePermissions("settings.edit")
  remove(@Param("id", ParseUUIDPipe) id: string, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.pipelines.remove(id, me, requestIp(req))
  }
}
