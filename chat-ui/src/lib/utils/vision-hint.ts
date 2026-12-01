/**
 * What to say when an image cannot be attached because the loaded model has
 * no vision (llama-server's /props reports no `vision` modality).
 *
 * It used to say only "Images require a vision-capable model", which reads as
 * "pick another model". Usually the model CAN see: it was loaded without its
 * vision projector (mmproj), which Nest's Model page can now find and add
 * ("Look for vision", redstart-nest vision-finder.mjs). Found 2026-11-30: the
 * owner had two vision-capable models and no idea a projector was needed.
 *
 * An admin can fix it, so they are told where; anyone else is told whom to ask.
 * No final full stop: the upload dialog adds one after the reason.
 */
export function visionUnavailableText(isAdmin: boolean): string {
	return isAdmin
		? 'The loaded model cannot read images: it was started without a vision projector. In Nest, open the Model page and press "Look for vision" on this model to add one, then restart the model'
		: 'The loaded model cannot read images. Ask whoever runs this Redstart server to add vision to it (Nest → Model → "Look for vision")';
}
