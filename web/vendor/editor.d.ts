export function createAdvancedEditor(options: {
  parent: HTMLElement, path: string, text: string, anchor: number, head: number, label: string,
  change(value: string):void, save():Promise<void>,
  note?(message: string):void, readImport?(path:string):Promise<any>, openDefinition?(path:string,line:number):void,
  status(line:number, col:number, lines:number, selections:number):void,
}): {
  typed:boolean, action(name:string):unknown,
  sync(value:string, readOnly:boolean):void,
  goToLine(line:number):void,
  find():boolean, focus():void, describe():void, destroy():void,
  main():{from:number,to:number},
  selections():{from:number,to:number,text:string}[],
};
