import { Transform } from "class-transformer";
import { IsEmail, IsOptional, IsString, MaxLength } from "class-validator";

// Both fields are optional hints: a blank value means "not given", not an invalid email
// (an empty hint used to block "Hubungkan Akun Google" with a 400, QA D5).
const trimToOptional = ({ value }: { value: unknown }) => {
  if (typeof value !== "string") {
    return value;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
};

export class GoogleOAuthUrlDto {
  @IsOptional()
  @IsEmail()
  @MaxLength(190)
  @Transform(trimToOptional)
  email_hint?: string;

  @IsOptional()
  @IsString()
  @MaxLength(190)
  @Transform(trimToOptional)
  display_name?: string;
}
