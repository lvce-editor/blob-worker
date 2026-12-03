import { base64StringToBlob, binaryStringToBlob, blobToBinaryString } from '../Blob/Blob.ts'
import { handleMessagePort } from '../HandleMessagePort/HandleMessagePort.ts'
import { terminate } from '../Terminate/Terminate.ts'

export const commandMap = {
  'Blob.base64StringToBlob': base64StringToBlob,
  'Blob.binaryStringToBlob': binaryStringToBlob,
  'Blob.blobToBinaryString': blobToBinaryString,
  'Blob.handleMessagePort': handleMessagePort,
  'Blob.terminate': terminate,
}
