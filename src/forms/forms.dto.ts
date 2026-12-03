import { Transform } from "class-transformer"
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsObject, IsOptional, IsString, IsUUID, MaxLength } from "class-validator"

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value)
const emptyToNull = ({ value }: { value: unknown }) => (typeof value === "string" && value.trim() === "" ? null : value)

export class CreateFormDto {
  @Transform(trim) @IsString() @MaxLength(80) name!: string
  @IsIn(["inbound", "stage"]) purpose!: string
}

/** The builder's changes; fields are checked by the service (form-rules). */
export class UpdateFormDto {
  @Transform(trim) @IsOptional() @IsString() @MaxLength(80) name?: string
  @Transform(trim) @IsOptional() @IsString() @MaxLength(60) slug?: string
  @IsOptional() @IsString() @MaxLength(2000) intro?: string | null
  @IsOptional() @IsString() @MaxLength(1000) thankYou?: string | null
  @IsOptional() @IsString() @MaxLength(150) inviteSubject?: string | null
  @IsOptional() @IsString() @MaxLength(3000) inviteMessage?: string | null
  @Transform(emptyToNull) @IsOptional() @IsUUID() pipelineId?: string | null
  @IsOptional() fields?: unknown
}

export class SetFormActiveDto {
  @IsBoolean() active!: boolean
}

/** A visitor's answers. `hp` is the hidden trap field; `token` the personal link of a stage form. */
export class SubmitFormDto {
  @IsObject() answers!: Record<string, unknown>
  @IsOptional() @IsString() @MaxLength(100) token?: string
  @IsOptional() @IsString() @MaxLength(200) hp?: string
}

export class AcceptEnquiryDto {
  @IsUUID() brandId!: string
  @Transform(emptyToNull) @IsOptional() @IsUUID() personId?: string | null
  @Transform(emptyToNull) @IsOptional() @IsUUID() pipelineId?: string | null
}

export class DeclineEnquiryDto {
  @IsIn(["prospective", "partner", "not_relevant"]) code!: string
  @Transform(trim) @IsOptional() @IsString() @MaxLength(1000) note?: string
}

export class SendFormDto {
  @IsUUID() formId!: string
  /** The brand's contacts to email (one link each). */
  @IsArray() @ArrayMaxSize(20) @IsUUID("all", { each: true }) personIds!: string[]
}
