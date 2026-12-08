import { LRParser } from '@lezer/lr';
import { LanguageSupport, LRLanguage } from '@codemirror/language';
import { CompletionSource } from '@codemirror/autocomplete';

declare const parser: LRParser

declare const kotlinLanguage: LRLanguage;
/**
Autocompletion for Kotlin's keywords and the parts of the standard library
that are reached for often enough to be worth proposing.
*/
declare const kotlinCompletion: CompletionSource;
/**
Kotlin language support, with completion for keywords and the standard
library.
*/
declare function kotlin(): LanguageSupport;

export { kotlin, kotlinCompletion, kotlinLanguage, parser };
