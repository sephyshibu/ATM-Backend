import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req } from "@nestjs/common"
import { Throttle } from "@nestjs/throttler"
import { Transform, Type } from "class-transformer"
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from "class-validator"

import { CurrentUser, RequirePermissions } from "../common/decorators"
import { requestIp, type AppRequest, type RequestUser } from "../common/request-user"
import { EnrichmentService } from "./enrichment.service"

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value)
const emptyToUndef = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() || undefined : value)

class IcpDto {
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsString({ each: true }) @MaxLength(80, { each: true }) titles?: string[]
  @Transform(emptyToUndef) @IsOptional() @IsString() @MaxLength(120) industry?: string
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(10_000_000) minEmployees?: number
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(10_000_000) maxEmployees?: number
  /** A query in Clay's grammar, written by hand: used instead of the fields above. */
  @Transform(emptyToUndef) @IsOptional() @IsString() @MaxLength(4000) query?: string
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number
}
class MoreDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number
}
class CompanyDto {
  @Transform(emptyToUndef) @IsOptional() @IsString() @MaxLength(200) companyName?: string
  @Transform(emptyToUndef) @IsOptional() @IsString() @MaxLength(200) domain?: string
  @Transform(emptyToUndef) @IsOptional() @IsString() @MaxLength(300) linkedinUrl?: string
}
class ContactDto {
  @Transform(trim) @IsString() @MinLength(3) @MaxLength(200) fullName!: string
  @Transform(emptyToUndef) @IsOptional() @IsString() @MaxLength(200) companyName?: string
  @Transform(emptyToUndef) @IsOptional() @IsString() @MaxLength(200) domain?: string
  @Transform(emptyToUndef) @IsOptional() @IsString() @MaxLength(300) linkedinUrl?: string
}
class EmailsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsUUID("all", { each: true }) ids!: string[]
}
class AddDto {
  @IsUUID() brandId!: string
  @Transform(trim) @IsOptional() @IsString() @MaxLength(100) firstName?: string
  @Transform(trim) @IsOptional() @IsString() @MaxLength(100) lastName?: string
  @Transform(trim) @IsOptional() @IsString() @MaxLength(150) jobTitle?: string
  @Transform(({ value }) => (typeof value === "string" ? value.trim() || null : value)) @IsOptional() @IsString() @MaxLength(254) email?: string | null
}
class DismissDto {
  @IsBoolean() dismissed!: boolean
}
class EnrichBrandsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @IsUUID("all", { each: true }) brandIds!: string[]
  @IsOptional() @IsBoolean() people?: boolean
  @IsOptional() @IsBoolean() emails?: boolean
  @IsOptional() @IsBoolean() company?: boolean
}
class VerifyDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsUUID("all", { each: true }) ids!: string[]
}
class ApplyCompanyDto {
  @IsArray() @ArrayMaxSize(10) @IsIn(["description", "linkedinUrl", "country"], { each: true }) fields!: string[]
}

// Find people with Clay. Looking at the review list: "View brands and people". Searching, finding emails (they use
// Clay credits) and adding people to the CRM: "Add and edit records".

@Controller("enrichment")
export class EnrichmentController {
  constructor(private readonly e: EnrichmentService) {}

  @Get("status")
  @RequirePermissions("records.view")
  status() {
    return this.e.status()
  }

  @Post("test")
  @HttpCode(200)
  @RequirePermissions("records.edit")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  test() {
    return this.e.test()
  }

  @Get("reference")
  @RequirePermissions("records.view")
  reference() {
    return this.e.reference()
  }

  @Get("searches")
  @RequirePermissions("records.view")
  searches() {
    return this.e.searches()
  }

  @Get("searches/:id")
  @RequirePermissions("records.view")
  search(@Param("id", ParseUUIDPipe) id: string) {
    return this.e.search(id)
  }

  @Post("icp")
  @HttpCode(200)
  @RequirePermissions("records.edit")
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  icp(@Body() dto: IcpDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.e.icp(dto, me, requestIp(req))
  }

  @Post("searches/:id/more")
  @HttpCode(200)
  @RequirePermissions("records.edit")
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  more(@Param("id", ParseUUIDPipe) id: string, @Body() dto: MoreDto) {
    return this.e.more(id, dto.limit)
  }

  @Post("company")
  @HttpCode(200)
  @RequirePermissions("records.edit")
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  company(@Body() dto: CompanyDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.e.companyPeople(dto, me, requestIp(req))
  }

  @Post("contact")
  @HttpCode(200)
  @RequirePermissions("records.edit")
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  contact(@Body() dto: ContactDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.e.contactEmail(dto, me, requestIp(req))
  }

  @Post("emails")
  @HttpCode(200)
  @RequirePermissions("records.edit")
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  emails(@Body() dto: EmailsDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.e.findEmails(dto.ids, me, requestIp(req))
  }

  @Post("results/:id/add")
  @HttpCode(200)
  @RequirePermissions("records.edit")
  add(@Param("id", ParseUUIDPipe) id: string, @Body() dto: AddDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.e.add(id, dto, me, requestIp(req))
  }

  @Post("results/:id/dismiss")
  @HttpCode(200)
  @RequirePermissions("records.edit")
  dismiss(@Param("id", ParseUUIDPipe) id: string, @Body() dto: DismissDto) {
    return this.e.dismiss(id, dto.dismissed)
  }

  // ---- Enrich brands (from Records) and Verify

  @Post("brands")
  @HttpCode(200)
  @RequirePermissions("records.edit")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  enrichBrands(@Body() dto: EnrichBrandsDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.e.enrichBrands(dto, me, requestIp(req))
  }

  @Get("brands/:id")
  @RequirePermissions("records.view")
  brandResults(@Param("id", ParseUUIDPipe) id: string) {
    return this.e.brandResults(id)
  }

  @Post("results/verify")
  @HttpCode(200)
  @RequirePermissions("records.edit")
  verify(@Body() dto: VerifyDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.e.verifyMany(dto.ids, me, requestIp(req))
  }

  @Post("companies/:id/apply")
  @HttpCode(200)
  @RequirePermissions("records.edit")
  applyCompany(@Param("id", ParseUUIDPipe) id: string, @Body() dto: ApplyCompanyDto, @CurrentUser() me: RequestUser, @Req() req: AppRequest) {
    return this.e.applyCompany(id, dto.fields, me, requestIp(req))
  }

  @Post("companies/:id/dismiss")
  @HttpCode(200)
  @RequirePermissions("records.edit")
  dismissCompany(@Param("id", ParseUUIDPipe) id: string) {
    return this.e.dismissCompany(id)
  }
}
