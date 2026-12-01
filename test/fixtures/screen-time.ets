import { common, ConfigurationConstant } from '@kit.AbilityKit';

interface Setting {
  key: string
  name: string
  value: string
  light: Resource
  dark: Resource
  valueWidth: number
  progress: number
}

@Entry
@Component
struct Index {
  @State dark: boolean = false;
  @State share: boolean = true;
  private bars: number[][] = [[9,14,29],[12,15,43],[8,21,32],[14,17,47],[14,11,38],[8,17,24],[6,10,27]];
  private weekdays: string[] = ['M','T','W','T','F','S','S'];
  private items: Setting[] = [
    { key: 'messages', valueWidth: 42.53, name: 'Messages', value: '1h 18m', progress: 90, light: $r('app.media.light_messages'), dark: $r('app.media.dark_messages') },
    { key: 'safari', valueWidth: 27.5, name: 'Safari', value: '54m', progress: 62, light: $r('app.media.light_safari'), dark: $r('app.media.dark_safari') },
    { key: 'books', valueWidth: 27.09, name: 'Books', value: '32m', progress: 37, light: $r('app.media.light_books'), dark: $r('app.media.dark_books') },
    { key: 'downtime', valueWidth: 85.28, name: 'Downtime', value: '22:00 – 07:00', progress: 0, light: $r('app.media.light_downtime'), dark: $r('app.media.dark_downtime') },
    { key: 'limits', valueWidth: 37.11, name: 'Daily limit', value: '1 hour', progress: 0, light: $r('app.media.light_limits'), dark: $r('app.media.dark_limits') },
    { key: 'share', valueWidth: 40, name: 'Share Across Devices', value: '', progress: 0, light: $r('app.media.light_share'), dark: $r('app.media.dark_share') }
  ];
  private bg(): string { return this.dark ? '#101014' : '#f2f2f7'; }
  private card(): string { return this.dark ? '#222227' : '#ffffff'; }
  private ink(): string { return this.dark ? '#f4f4f7' : '#17171b'; }
  private sub(): string { return this.dark ? '#aaaab3' : '#62636c'; }
  private line(): string { return this.dark ? '#44444c' : '#d8d8df'; }
  private rail(): string { return this.dark ? '#36363e' : '#e9e9ef'; }
  private series(index: number): string {
    return (this.dark ? ['#839bff','#62cdbf','#f3b977'] : ['#496de3','#35a99c','#eca34f'])[index];
  }

  aboutToAppear(): void {
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    this.dark = context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
  }

  @Builder
  section(title: string, detail: string) {
    Row() {
      Text(title).fontSize(19).fontWeight(800).letterSpacing(-0.35).fontColor(this.ink()).height(24)
      Text(detail).fontSize(12).fontWeight(500).letterSpacing(0.2).fontColor(this.sub()).height(20)
    }.alignItems(VerticalAlign.Bottom).justifyContent(FlexAlign.SpaceBetween).width('100%').height(44).padding({bottom:7})
  }

  @Builder
  summary() {
    Column() {
      Text('Daily average').height(18).fontSize(13).fontWeight(500).letterSpacing(0.15).fontColor(this.sub())
      Row() {
        Text('3h 42m').width(102.16).height(35).padding({top:2}).fontSize(30).fontWeight(800).letterSpacing(-1).fontColor(this.ink()).id('average')
        Text('↓ 12% this week').fontSize(12).fontWeight(700).letterSpacing(0.12).translate({y:0.75}).fontColor(this.series(1))
      }.height(41).width('100%').justifyContent(FlexAlign.SpaceBetween)
      Row({space:6}) {
        Stack({alignContent: Alignment.BottomStart}) {
          Column() {
            ForEach([0,1,2], () => { Column().width('100%').height(1).backgroundColor(this.line()) })
          }.width('100%').height('100%').justifyContent(FlexAlign.SpaceBetween)
          Row() {
            ForEach(this.bars, (bar: number[], index: number) => {
              Column() {
                ForEach(bar, (h: number, segment: number) => {
                  Column().width('100%').height(h).backgroundColor(this.series(2 - segment))
                }, (_h: number, i: number) => i.toString())
              }.width(17).height(bar[0] + bar[1] + bar[2]).pixelRound({top:PixelRoundCalcPolicy.FORCE_FLOOR,bottom:PixelRoundCalcPolicy.FORCE_FLOOR}).borderRadius({topLeft:3,topRight:3}).clip(true).id('bar' + index)
            })
          }.width('100%').height('100%').alignItems(VerticalAlign.Bottom).justifyContent(FlexAlign.SpaceAround)
        }.layoutWeight(1).height('100%').id('chart')
        Column() {
          ForEach(['6h','3h','0'], (s: string) => { Text(s).height(11).fontSize(10).fontWeight(500).fontColor(this.sub()) })
        }.alignItems(HorizontalAlign.Start).width(22).height('100%').justifyContent(FlexAlign.SpaceBetween)
      }.width('100%').height(84).margin({top:8})
      Row() {
        ForEach(this.weekdays, (s: string) => {
          Text(s).width(17).textAlign(TextAlign.Center).fontSize(10).fontWeight(500).fontColor(this.sub())
        }, (_s: string, i: number) => i.toString())
      }.height(18).width('100%').padding({right:28}).justifyContent(FlexAlign.SpaceAround)
      Row({space:14}) {
        ForEach(['Social','Reading','Other'], (s: string, i: number) => {
          Row({space:5}) {
            Circle().width(7).height(7).fill(this.series(i))
            Text(s).fontSize(11).fontWeight(500).letterSpacing(0.25).fontColor(this.sub())
          }
        })
      }.height(24)
    }.alignItems(HorizontalAlign.Start).width('100%').padding({left:16,right:16,top:14,bottom:14})
      .borderRadius(16).backgroundColor(this.card()).id('summary')
  }

  @Builder
  group(start: number, key: string) {
    Column() {
      ForEach(this.items.slice(start, start + 3), (item: Setting, index: number) => {
        Stack({alignContent:Alignment.TopStart}) {
          Row({space:10}) {
            Image(this.dark ? item.dark : item.light).width(30).height(30).id('icon_' + item.key)
            Column() {
              Text(item.name).width('100%').height(20).fontSize(14.8).fontWeight(500).padding({top:1.5}).letterSpacing(0.18).fontColor(this.ink()).id('name_' + item.key)
              if (item.progress) {
                Row() { Column().width(item.progress).height(4).borderRadius(2).backgroundColor(this.series(index)) }
                  .width(106).height(4).borderRadius(2).backgroundColor(this.rail()).margin({top:4})
              }
            }.layoutWeight(1).alignItems(HorizontalAlign.Start)
            if (item.key === 'share') {
              Row() { Circle().width(20).height(20).fill(Color.White) }
                .width(40).height(24).padding(2).borderRadius(12).justifyContent(this.share ? FlexAlign.End : FlexAlign.Start)
                .backgroundColor(this.share ? '#34aa69' : this.rail()).onClick(() => { this.share = !this.share; })
                .accessibilityRole(AccessibilityRoleType.SWITCH).accessibilityChecked(this.share).accessibilityText(item.name).id('sharing')
            } else {
              Text(item.value).width(item.valueWidth).height(18).fontSize(13).fontWeight(500).letterSpacing(0.15).fontColor(this.sub())
                .minFontSize(12).maxFontSize(13).maxLines(1).textAlign(TextAlign.End)
            }
          }.height(54).width('100%').padding({left:14,right:14})
          if (index > 0) {
            Row() { Column().height(1).width('100%').backgroundColor(this.line()) }.width('100%').padding({left:54})
          }
        }.width('100%').height(54).id('row_' + item.key)
      })
    }.width('100%').borderRadius(16).clip(true).backgroundColor(this.card()).id(key)
  }

  @Builder
  tile(key: string, title: string, value: string, heights: number[], index: number) {
    Column() {
      Text(title).fontSize(13).fontWeight(500).letterSpacing(0.15).height(18).fontColor(this.sub())
      Text(value).fontSize(23).fontWeight(700).height(31).fontColor(this.ink())
      Row({space:3}) {
        ForEach(heights, (h: number) => {
          Column().layoutWeight(1).height(h).borderRadius({topLeft:2,topRight:2}).backgroundColor(this.series(index))
        }, (_h: number, i: number) => i.toString())
      }.width('100%').height(24).alignItems(VerticalAlign.Bottom)
    }.layoutWeight(1).alignItems(HorizontalAlign.Start).padding({top:12,bottom:12,left:14,right:14})
      .backgroundColor(this.card()).borderRadius(16).id(key)
  }

  @Builder
  budget() {
    Column() {
      Row() {
        Text('Social apps').fontSize(15).fontWeight(500).padding({top:1.5}).letterSpacing(0.18).fontColor(this.ink())
        Text('43 of 60 min').fontSize(13).fontWeight(500).letterSpacing(0.15).fontColor(this.sub())
      }.height(20).width('100%').justifyContent(FlexAlign.SpaceBetween)
      Row() { Column().width('72%').height(8).backgroundColor(this.series(2)).id('progress') }
        .width('100%').height(8).borderRadius(4).clip(true).backgroundColor(this.rail()).margin({top:10,bottom:7})
      Text('17 minutes remaining today').fontSize(13).fontWeight(500).letterSpacing(0.15).height(18).fontColor(this.sub())
    }.alignItems(HorizontalAlign.Start).width('100%').padding({left:16,right:16,top:14,bottom:14})
      .backgroundColor(this.card()).borderRadius(16).id('budget')
  }

  build() {
    Column() {
      Stack() {
        Text('‹ Settings').width('100%').padding({left:16}).fontSize(15).fontWeight(500).letterSpacing(0.15).translate({y:1}).fontColor(this.dark ? '#96acff' : '#315bd1')
        Text('Screen Time').fontSize(16).fontWeight(700).letterSpacing(0.18).translate({y:1}).fontColor(this.ink())
      }.height(48).width('100%').borderWidth({bottom:1}).borderColor(this.line()).id('navbar')
      Scroll() {
        Column() {
          Text('Weekly Activity').width('100%').height(40).fontSize(30).fontWeight(800).letterSpacing(-1).fontColor(this.ink()).id('pageTitle')
          Text('November 23 – 29').width('100%').height(22).fontSize(13).fontWeight(500).letterSpacing(0.15).fontColor(this.sub()).id('range')
          Row() {
            Text('Day').fontSize(13).fontColor(this.ink()).layoutWeight(1).textAlign(TextAlign.Center)
            Text('Week').height(28).fontSize(13).fontWeight(600).fontColor(this.ink()).layoutWeight(1).textAlign(TextAlign.Center)
              .backgroundColor(this.card()).borderRadius(7).id('weekTab')
          }.height(34).width('100%').padding(3).borderRadius(9).backgroundColor(this.dark ? '#303037' : '#e5e5ec')
            .margin({top:10,bottom:12}).id('period')
          this.summary()
          this.section('Most Used','Daily average')
          this.group(0,'rankings')
          this.section('Activity Details','This week')
          Row({space:10}) {
            this.tile('pickups','Pickups','48',[10,16,12,20,13,23,19,15,11,16,13,8],0)
            this.tile('notifications','Notifications','126',[7,13,19,23,16,21,12,15,12,20,10,7],1)
          }.width('100%').id('tiles')
          this.section('App Limits','Weekdays')
          this.budget()
          this.section('Schedule & Sharing','')
          this.group(3,'settings')
          Text('Activity is combined across devices signed in to your account.').width('100%').fontSize(12).fontWeight(500).letterSpacing(0.22).lineHeight(17)
            .fontColor(this.sub()).padding({top:9,left:4,right:4}).id('footer')
        }.width('100%').padding({top:10,bottom:18,left:16,right:16}).alignItems(HorizontalAlign.Start)
      }.height(602).width('100%').scrollBar(BarState.Off).id('activityScroll')
    }.width(360).height(650).backgroundColor(this.bg()).id('layoutRoot')
  }
}
