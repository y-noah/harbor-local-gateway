export const defaultFileTypes = ['word','pdf','image'];

export const fileTypeCatalog = [
  ['word','文字文档','doc docx docm wps odt rtf','application/msword application/rtf text/rtf application/vnd.oasis.opendocument.text application/vnd.openxmlformats-officedocument.wordprocessingml.document application/vnd.ms-word.document.macroenabled.12'],
  ['pdf','PDF','pdf','application/pdf'],
  ['image','图片与截图','png jpg jpeg webp gif bmp tif tiff avif svg heic heif','image/*'],
  ['sheet','电子表格','xls xlsx xlsm csv et ods','application/vnd.ms-excel application/vnd.openxmlformats-officedocument.spreadsheetml.sheet application/vnd.ms-excel.sheet.macroenabled.12 application/vnd.oasis.opendocument.spreadsheet text/csv'],
  ['slides','演示文稿','ppt pptx pptm dps odp','application/vnd.ms-powerpoint application/vnd.openxmlformats-officedocument.presentationml.presentation application/vnd.ms-powerpoint.presentation.macroenabled.12 application/vnd.oasis.opendocument.presentation'],
  ['archive','压缩包','zip rar 7z tar gz tgz','application/zip application/x-zip-compressed application/vnd.rar application/x-rar-compressed application/x-7z-compressed application/x-tar application/gzip'],
  ['text','纯文本','txt','text/plain'],
  ['markdown','Markdown','md markdown','text/markdown text/x-markdown']
].map(([id,label,extensions,mimes])=>({id,label,extensions:extensions.split(' '),mimes:mimes.split(' ')}));
